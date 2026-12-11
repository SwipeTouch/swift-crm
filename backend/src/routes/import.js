const express = require('express');
const multer = require('multer');
const XLSX = require('xlsx');
const prisma = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { getConfig } = require('../lib/config');
const { normalizeContactPhones } = require('../lib/phones');

const router = express.Router();
router.use(requireAuth);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

// Maps many possible spreadsheet header spellings to our lead fields.
const HEADER_ALIASES = {
  schoolName: ['school name', 'school', 'name', 'institution'],
  board: ['board', 'school board'],
  studentStrength: ['student strength', 'students', 'strength', 'student count', 'no of students'],
  region: ['region', 'zone', 'state'],
  location: ['location', 'city', 'address', 'area'],
  contactName: ['contact name', 'contact', 'contact person'],
  contactType: ['contact type', 'type'],
  contactPhone: ['contact phone', 'phone', 'mobile', 'contact no', 'contact number'],
  stage: ['stage', 'level'],
  source: ['source'],
  totalContractValue: ['total contract value', 'tcv', 'contract value'],
  pspmRate: ['pspm rate', 'pspm', 'per student per month'],
  cac: ['cac', 'cost of customer acquisition', 'customer acquisition cost', 'acquisition cost'],
  leadDate: ['lead date', 'date'],
  reminderAt: ['reminder', 'reminder date', 'notification reminder'],
};

function buildHeaderMap(headerRow) {
  const map = {};
  headerRow.forEach((raw, idx) => {
    const h = String(raw || '').trim().toLowerCase();
    for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
      if (aliases.includes(h)) map[field] = idx;
    }
  });
  return map;
}

function normalizeContactType(v) {
  const s = String(v || '').trim().toUpperCase();
  if (s.startsWith('INFLU')) return 'INFLUENCER';
  if (s.startsWith('PROMOT')) return 'PROMOTER';
  return null;
}

// Columns that must be present in the header and filled on every row.
const REQUIRED_COLUMNS = [
  { field: 'schoolName', label: 'School Name' },
  { field: 'board', label: 'Board' },
  { field: 'studentStrength', label: 'Student Strength' },
  { field: 'location', label: 'Location' },
  { field: 'totalContractValue', label: 'Total Contract Value' },
  { field: 'contactPhone', label: 'Contact Phone' },
  { field: 'contactName', label: 'Contact Name' },
  { field: 'stage', label: 'Stage' },
];

function joinLabels(labels) {
  if (labels.length <= 1) return labels[0] || '';
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
  return `${labels.slice(0, -1).join(', ')}, and ${labels[labels.length - 1]}`;
}

// Match an imported stage value to a configured stage id (by id or name).
// Blank and unknown values are rejected; they are not defaulted to the first stage.
function matchStage(v, stages) {
  const raw = String(v ?? '').trim();
  if (!raw) return { blank: true };
  const s = raw.toLowerCase().replace(/\./g, '');
  const aliases = {
    'not interested': 'not-interested',
    'not int': 'not-interested',
  };
  const alias = aliases[s];
  const match = stages.find((st) => {
    const id = String(st.id).toLowerCase();
    const name = String(st.name).toLowerCase().replace(/\./g, '');
    return id === s || name === s || id === alias;
  });
  return match ? { id: match.id } : { raw };
}

const IMPORT_HEADERS = [
  'School Name', 'Board', 'Student Strength', 'Region', 'Location',
  'Contact Name', 'Contact Type', 'Contact Phone', 'Stage', 'Source',
  'Total Contract Value', 'PSPM Rate', 'CAC', 'Lead Date', 'Reminder',
];

// One example school for every stage, so the sample shows how each value is written.
const SAMPLE_ROWS = [
  ['Delhi Public School', 'CBSE', 1200, 'North', 'New Delhi', 'Mr Sharma', 'Promoter', '9876543210', 'Cold', 'Field visit', 500000, 250, 15000, '2026-10-01', '2026-11-15'],
  ["St Xavier's High School", 'ICSE', 800, 'South', 'Chennai', 'Mrs Rao', 'Influencer', '9840011122', 'Warm', 'Referral', 350000, 200, 12000, '2026-09-12', '2026-11-20'],
  ['Kendriya Vidyalaya', 'CBSE', 1500, 'West', 'Pune', 'Mr Kadam', 'Promoter', '9822012345', 'Hot', 'Exhibition', 750000, 180, 18000, '2026-08-20', '2026-11-10'],
  ['Greenwood Public School', 'State Board', 450, 'East', 'Kolkata', 'Ms Iyer', 'Influencer', '9830012345', 'Negotiation', 'Website', 220000, 150, 8000, '2026-07-05', '2026-11-18'],
  ['City Montessori School', 'ICSE', 3000, 'North', 'Lucknow', 'Mr Verma', 'Promoter', '9790012345', 'Closure', 'Field visit', 1200000, 160, 25000, '2026-06-01', ''],
  ['Bhavans Vidyalaya', 'State Board', 350, 'West', 'Ahmedabad', 'Ms Desai', 'Influencer', '9720012345', 'Not Interested', 'Cold call', 0, 0, 4000, '2026-10-20', '2026-11-25'],
  ['Ryan International School', 'CBSE', 2000, 'North', 'Jaipur', 'Mr Mehta', 'Promoter', '9810011223', 'Stale', 'Cold call', 900000, 220, 20000, '2026-04-15', ''],
  ['DAV Public School', 'CBSE', 600, 'South', 'Bengaluru', 'Mrs Nair', 'Influencer', '9900012345', 'Warm', 'Partner', 280000, 175, 9000, '2026-09-28', '2026-12-01'],
  ['National Public School', 'CBSE', 1800, 'South', 'Bengaluru', 'Mr Krishnan', 'Promoter', '9880012345', 'Hot', 'Exhibition', 640000, 190, 16000, '2026-08-02', '2026-11-28'],
];

function sendWorkbook(res, rows, filename) {
  const ws = XLSX.utils.aoa_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Leads');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buf);
}

// GET /api/import/template — header row only, so it stays distinct from the filled sample.
router.get('/template', requireRole('SUPER_ADMIN', 'MANAGER'), (req, res) => {
  sendWorkbook(res, [IMPORT_HEADERS], 'leads-import-template.xlsx');
});

// GET /api/import/sample — header row plus several example schools
router.get('/sample', requireRole('SUPER_ADMIN', 'MANAGER'), (req, res) => {
  sendWorkbook(res, [IMPORT_HEADERS, ...SAMPLE_ROWS], 'leads-import-sample.xlsx');
});

// POST /api/import — Admin + Manager. multipart: file=<xlsx>, funnelId=<optional default funnel>
router.post('/', requireRole('SUPER_ADMIN', 'MANAGER'), upload.single('file'), async (req, res) => {
  const cfg = await getConfig(req.tenantId);
  if (cfg.readOnly && req.user.role !== 'SUPER_ADMIN') {
    return res.status(403).json({ error: 'The system is in read-only mode (set by the administrator).' });
  }
  if (!req.file) return res.status(400).json({ error: 'No file uploaded (field name "file")' });

  let rows;
  try {
    const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    rows = XLSX.utils.sheet_to_json(sheet, { header: 1, blankrows: false, defval: '' });
  } catch (e) {
    return res.status(400).json({ error: 'Could not parse the file. Please upload a valid .xlsx/.csv.' });
  }
  if (!rows || rows.length < 2) {
    return res.status(400).json({ error: 'The file has no data rows below the header.' });
  }

  const headerMap = buildHeaderMap(rows[0]);
  const missingColumns = REQUIRED_COLUMNS.filter((c) => headerMap[c.field] === undefined).map((c) => c.label);
  if (missingColumns.length) {
    const noun = missingColumns.length === 1 ? 'column' : 'columns';
    return res.status(400).json({
      error: `The header row is missing required ${noun}: ${joinLabels(missingColumns)}.`,
    });
  }

  const defaultFunnelId = req.body.funnelId ? parseInt(req.body.funnelId, 10) : null;
  if (!defaultFunnelId) {
    return res.status(400).json({ error: 'Choose a funnel. Every imported row must be assigned to one.' });
  }
  const useCalendarDate = req.body.dateMode === 'calendar';
  let calendarDate = null;
  if (useCalendarDate) {
    calendarDate = new Date(req.body.leadDate);
    if (Number.isNaN(calendarDate.getTime())) {
      return res.status(400).json({ error: 'Pick a lead date on the calendar' });
    }
  }
  // A posted default funnel must belong to this tenant.
  if (defaultFunnelId) {
    const f = await prisma.funnel.findFirst({ where: { id: defaultFunnelId, tenantId: req.tenantId }, select: { id: true } });
    if (!f) return res.status(400).json({ error: 'The selected funnel is not valid for this client' });
  }
  const defaultOwnerId = req.user.role === 'SALES_REP' ? req.user.id : null;

  const toCreate = [];
  const errors = [];
  const get = (row, field) => (headerMap[field] !== undefined ? row[headerMap[field]] : '');

  const toNum = (v) => {
    if (v === '' || v === null || v === undefined) return null;
    const n = parseFloat(String(v).replace(/[^0-9.]/g, ''));
    return Number.isNaN(n) ? null : n;
  };
  const toDate = (v) => {
    if (!v) return null;
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  };
  const stageNames = cfg.stages.map((s) => s.name).join(', ');

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const schoolName = String(get(row, 'schoolName') || '').trim();
    const board = String(get(row, 'board') || '').trim();
    const location = String(get(row, 'location') || '').trim();
    const contactName = String(get(row, 'contactName') || '').trim();
    const contactPhone = normalizeContactPhones(get(row, 'contactPhone'));
    const blank = (v) => v === '' || v === null || v === undefined;
    const missing = [];
    const problems = [];

    if (!schoolName) missing.push('School Name');
    if (!board) missing.push('Board');

    const strengthRaw = get(row, 'studentStrength');
    let studentStrength = null;
    if (blank(strengthRaw)) missing.push('Student Strength');
    else {
      const n = parseInt(String(strengthRaw).replace(/[^0-9]/g, ''), 10);
      if (Number.isNaN(n)) problems.push('Student Strength must be a number');
      else studentStrength = n;
    }

    if (!location) missing.push('Location');

    const tcvRaw = get(row, 'totalContractValue');
    let totalContractValue = null;
    if (blank(tcvRaw)) missing.push('Total Contract Value');
    else {
      totalContractValue = toNum(tcvRaw);
      if (totalContractValue === null) problems.push('Total Contract Value must be a number');
    }

    if (!contactPhone) missing.push('Contact Phone');
    if (!contactName) missing.push('Contact Name');

    const stageMatch = matchStage(get(row, 'stage'), cfg.stages);
    let stage = null;
    if (stageMatch.blank) missing.push('Stage');
    else if (!stageMatch.id) problems.push(`Stage "${stageMatch.raw}" is not a configured stage. Use one of: ${stageNames}`);
    else stage = stageMatch.id;

    if (missing.length) problems.unshift(`Missing ${joinLabels(missing)}`);
    if (problems.length) {
      errors.push({ row: i + 1, error: problems.join('. ') });
      continue;
    }
    const lead = {
      schoolName,
      board,
      studentStrength,
      region: String(get(row, 'region') || '').trim() || null,
      location,
      contactName,
      contactType: normalizeContactType(get(row, 'contactType')),
      contactPhone,
      stage,
      source: String(get(row, 'source') || '').trim() || 'XLSX import',
      totalContractValue,
      pspmRate: toNum(get(row, 'pspmRate')),
      cac: toNum(get(row, 'cac')),
      reminderAt: toDate(get(row, 'reminderAt')),
      funnelId: defaultFunnelId,
      ownerId: defaultOwnerId,
    };
    if (useCalendarDate) {
      lead.leadDate = calendarDate;
    } else {
      const ld = toDate(get(row, 'leadDate'));
      if (ld) lead.leadDate = ld;
    }
    toCreate.push(lead);
  }

  if (toCreate.length === 0) {
    return res.status(400).json({ error: 'No valid rows found', errors });
  }

  // Create leads + their initial stage-history + an import batch record in one transaction.
  const created = await prisma.$transaction(async (tx) => {
    const batch = await tx.importBatch.create({
      data: { tenantId: req.tenantId, filename: req.file.originalname || 'upload.xlsx', rowCount: toCreate.length, uploadedById: req.user.id },
    });
    for (const lead of toCreate) {
      await tx.lead.create({
        data: {
          ...lead,
          tenantId: req.tenantId,
          history: { create: { tenantId: req.tenantId, toStage: lead.stage, note: `Imported (batch ${batch.id})`, changedById: req.user.id } },
        },
      });
    }
    return toCreate.length;
  });

  res.status(201).json({ created, skipped: errors.length, errors });
});

module.exports = router;
