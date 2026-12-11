// ====================== SOURCE SYNC — read the ticket source with Apps Script ======================
//
// WHAT THIS REPLACES
//
// The five ticket tabs used to be IMPORTRANGE formulas in the sheet itself, for example:
//
//   =IFERROR(QUERY(IMPORTRANGE("https://docs.google.com/spreadsheets/d/159m0...","2025 NOC TICKETS!A2:U"),
//                   "Select * where Col1 = 'OLT/SWITCH' and ... ORDER BY Col14 ASC"), "OLT/SWITCH")
//
// On 2026-12-11 the imports in "GVSI NetPulse Database" stopped refreshing: every tab was frozen at
// 08:14 while a copy of the same workbook, made later, showed 15:30 data. A copy recalculates every
// formula, which is why the copy looked correct. The source itself was fine.
//
// This file removes IMPORTRANGE from the read path. The bound script opens the source spreadsheet by
// ID, applies the same filter and the same sort as the old QUERY, and writes the rows into the tab as
// VALUES. Nothing in the sheet has to recalculate for a new ticket to appear, so the failure mode
// above cannot happen again: either this function runs and the tab changes, or its log says why not.
//
// HOW IT RUNS
//
//   syncTicketSheetsFromSource()   every 10 minutes, from TRIGGER_PLAN in triggers.gs
//
// The schedule is 10 minutes, not 5, because of the Apps Script daily trigger budget (90 minutes on a
// consumer account): warmDataCaches and processBackboneTickets already run every 5 minutes. A run
// that finds the source unchanged still pays for two spreadsheet reads (~2-4 s) and no writes, and it
// exits without touching the tabs or the app caches.
//
// WHAT IT WRITES, AND WHAT IT MUST NOT
//
// Only the imported columns are written: A-U for OLT/Node/Backbone, A-AA for LCP, A-X for 2025 NAP.
// The helper columns beside them stay formulas — Y/Z/AB on OLT DOWN Tickets (OLT names, client counts),
// AB/AC on LCP Tickets (affected nodes, subscribers), Y/AA on Node DOWN Tickets. The helper formula in
// row 2 is copied down to every data row in R1C1 form, so a formula that pointed at I2 points at I5
// when it lands on row 5. Those columns are why a plain value paste is not enough.
//
// The IMPORTRANGE formula in A2 is removed on the first run. Writing over part of an array formula is
// an error, so the import columns are cleared before the new values are written.
//
// WHAT IT REFUSES TO DO
//
//   - Read a source it cannot open. A permission or ID problem is logged, and every tab is left exactly
//     as it was; an empty tab would read as "no tickets", which is a lie the app would repeat.
//   - Write when the source has not changed. A digest of the built rows is kept in Script Properties,
//     so an idle pass costs two reads and one property read.
//   - Clear every tab because the source answered nothing. Zero matching rows in ALL five tabs is
//     not an all-clear; it is a wrong or empty source. The tabs keep their last good copy.
//   - Break a tab it cannot fill. Each tab is written in its own try/catch; one failure does not stop
//     the other four, and neither the digest nor the status record is stored, so the next run retries
//     and diagnostics keeps reporting the old (honest) ages.
//
// AFTER A WRITE
//
// The app caches each module, and the warm pass rebuilds it every 5 minutes. A script write does NOT
// fire the onEdit handler (Google does not run triggers for script writes), so this file calls
// invalidateDataCache_() itself when the changed tab feeds a module. That drops the cache and moves
// the revision immediately instead of waiting for the next warm pass.
//
// ONE-TIME SETUP
//
//   1. Run previewSourceImport() in the editor. It logs how many rows each tab would get and the
//      newest ticket date per tab, and writes nothing.
//   2. Run syncTicketSheetsFromSource() once. The first run asks for access to the source spreadsheet
//      (openById) and removes the IMPORTRANGE formulas from A2.
//   3. Run setupAllTriggers() from triggers.gs, so the 10-minute trigger exists.

var SOURCE_SS_ID = '159m0SlQEB-oUSGHGADISir5i6z0XvjIus0AdRtE24Lg';
var SOURCE_NOC_TAB = '2025 NOC TICKETS';
var SOURCE_NAP_TAB = '2025 NAP';

/* The digest of the last payload this script wrote. Script Properties rather than CacheService,
   because a cache can expire between two runs and would turn every run into a rewrite. */
var SOURCE_SYNC_DIGEST_PROP = 'source_sync_digest_v1';

/* What the last successful pass put in each tab: row count and the newest ticket date. The diag
   route reads this and flags a tab whose newest ticket is over an hour old. It is a record rather
   than a sheet read so that ?action=diag stays a pure read — see the header of diagnostics.gs. */
var SOURCE_SYNC_STATUS_PROP = 'source_sync_status_v1';

/* Column 14 is N (DOWN TIME), the date the old QUERY sorted by. Column 12 is L (ISSUE). */
var SOURCE_TYPE_COL = 1;
var SOURCE_ISSUE_COL = 12;
var SOURCE_DATE_COL = 14;

/* One destination tab per entry. `cols` is exactly the width the old IMPORTRANGE used, so the helper
   columns to its right are never written here. `helpers` lists the 1-based columns whose row-2
   formula is copied down after a write. */
var SOURCE_IMPORTS = [
  {
    tab: 'OLT DOWN Tickets',
    source: 'noc',
    cols: 21,
    type: 'OLT/SWITCH',
    issues: ['OLT DOWN', 'OLT UPLINK DOWN', 'OLT UPLINK LOW POWER', 'OLT SERVICE DEGRADATION'],
    orderBy: [14],
    helpers: [22, 23, 24, 25, 26, 27, 28],
    invalidate: ['olt']
  },
  {
    tab: 'Node DOWN Tickets',
    source: 'noc',
    cols: 21,
    type: 'BACKBONE',
    issues: ['NODE DOWN'],
    orderBy: [14],
    helpers: [22, 23, 24, 25, 26, 27],
    invalidate: ['node']
  },
  {
    tab: 'Backbone Tickets',
    source: 'noc',
    cols: 21,
    type: 'BACKBONE',
    issues: ['LINK DOWN', 'LOW POWER'],
    orderBy: [14],
    helpers: [22, 23, 24, 25, 26],
    invalidate: ['backbone']
  },
  {
    tab: 'LCP Tickets',
    source: 'noc',
    cols: 27,
    type: 'LCP',
    issues: null,
    orderBy: [4, 1],
    helpers: [28, 29],
    invalidate: ['lcp']
  },
  {
    tab: '2025 NAP',
    source: 'nap',
    cols: 24,
    type: 'NAP',
    issues: null,
    orderBy: [4, 1],
    helpers: [],
    invalidate: ['nap']
  }
];

function syncTicketSheetsFromSource() {
  var started = Date.now();
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  var source;
  try {
    source = SpreadsheetApp.openById(SOURCE_SS_ID);
  } catch (err) {
    /* Nothing was written: the tabs still hold the last good copy. Say exactly what to fix. */
    Logger.log('❌ source sync skipped: cannot open the source spreadsheet (' + SOURCE_SS_ID + '): ' +
               err.message + '. Share it with the account that owns this script, as Viewer.');
    return;
  }

  /* Read each source tab once, not once per destination. A read failure leaves every tab alone. */
  var grids;
  try {
    grids = readSourceTabs_(source);
  } catch (err) {
    Logger.log('❌ source sync skipped: ' + err.message + '. Every tab was left as it was.');
    return;
  }

  /* Build every payload before writing anything, so a bad filter cannot leave a half-written set. */
  var payloads = {};
  var counts = {};
  var digestParts = [];
  var totalRows = 0;
  for (var j = 0; j < SOURCE_IMPORTS.length; j++) {
    var s = SOURCE_IMPORTS[j];
    var rows = selectSourceRows_(grids[s.source] || [], s);
    payloads[s.tab] = rows;
    counts[s.tab] = rows.length;
    totalRows += rows.length;
    digestParts.push(s.tab + ':' + JSON.stringify(rows));
  }

  /* A source that answers no rows for all five tabs is not an all-clear. Keep the last good copy. */
  if (!totalRows) {
    Logger.log('❌ source sync skipped: the source returned no matching rows for any tab. ' +
               'Every tab was left as it was — check the source range and filter.');
    return;
  }

  var status = sourceSyncStatus_(payloads);
  var digest = digestOf_(digestParts.join('|'));
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty(SOURCE_SYNC_DIGEST_PROP) === digest) {
    /* The tabs already hold this source, but the pass did run. Refresh the stamp so diagnostics can
       tell "nothing new" apart from "nobody is running this". */
    props.setProperty(SOURCE_SYNC_STATUS_PROP, JSON.stringify(status));
    Logger.log('source sync: no change in ' + Math.round(Date.now() - started) + 'ms — ' +
               describeCounts_(counts) + ' (nothing written)');
    return;
  }

  var failed = [];
  for (var k = 0; k < SOURCE_IMPORTS.length; k++) {
    var spec = SOURCE_IMPORTS[k];
    var sheet = ss.getSheetByName(spec.tab);
    if (!sheet) {
      failed.push(spec.tab + ' (sheet not found)');
      Logger.log('❌ source sync: tab "' + spec.tab + '" does not exist. Nothing written to it.');
      continue;
    }
    try {
      writeSourceRows_(sheet, payloads[spec.tab], spec);
      Logger.log('✅ source sync: ' + spec.tab + ' — ' + counts[spec.tab] + ' row(s)');
    } catch (err) {
      failed.push(spec.tab + ' (' + err.message + ')');
      Logger.log('❌ source sync: ' + spec.tab + ' failed: ' + err.message);
    }
  }

  /* OLT aging and Backbone links are written by their own triggers (15 and 5 minutes). Calling those
     functions here too would repeat work the plan already schedules. */

  /* The summary tabs (NLZ NAP Report, NLZ LCP Report) are formulas over these rows. Flush first, so
     the cache invalidation below cannot send the next reader to a summary that has not recalculated. */
  try {
    SpreadsheetApp.flush();
  } catch (err) {
    Logger.log('source sync: flush failed: ' + err.message);
  }

  if (failed.length) {
    /* No digest: the next run must try these tabs again. */
    Logger.log('⚠️ source sync finished in ' + Math.round(Date.now() - started) + 'ms with ' +
               failed.length + ' failure(s): ' + failed.join(', '));
    return;
  }

  props.setProperty(SOURCE_SYNC_DIGEST_PROP, digest);
  props.setProperty(SOURCE_SYNC_STATUS_PROP, JSON.stringify(status));

  /* A script write does not fire onEdit, so move the revision and drop the caches here. One call per
     module, because invalidateDataCache_ also bumps that module's revision. */
  if (typeof invalidateDataCache_ === 'function') {
    for (var m = 0; m < SOURCE_IMPORTS.length; m++) {
      var done = SOURCE_IMPORTS[m];
      try {
        invalidateDataCache_(done.invalidate, 'source-sync:' + done.tab);
      } catch (err) {
        Logger.log('source sync: cache invalidation failed for ' + done.tab + ': ' + err.message);
      }
    }
  }

  Logger.log('source sync finished in ' + Math.round(Date.now() - started) + 'ms — ' +
             describeCounts_(counts));
}

/**
 * Dry run for the editor: what each tab would receive, without writing, without moving the digest,
 * and without touching the app caches. Run this after a formula or source change.
 */
function previewSourceImport() {
  var source;
  try {
    source = SpreadsheetApp.openById(SOURCE_SS_ID);
  } catch (err) {
    Logger.log('❌ preview: cannot open the source spreadsheet: ' + err.message +
               '. Share it with this account as Viewer.');
    return;
  }

  var grids;
  try {
    grids = readSourceTabs_(source);
  } catch (err) {
    Logger.log('❌ preview: ' + err.message);
    return;
  }

  for (var i = 0; i < SOURCE_IMPORTS.length; i++) {
    var spec = SOURCE_IMPORTS[i];
    var rows = selectSourceRows_(grids[spec.source] || [], spec);
    Logger.log('preview: ' + spec.tab + ' — ' + rows.length + ' row(s), newest ' +
               newestDate_(rows) + (rows.length ? '' : ' (the tab would end up empty)'));
  }
  Logger.log('preview: nothing was written.');
}

/* ---------------- reading ---------------- */

function readSourceTabs_(source) {
  var names = { noc: SOURCE_NOC_TAB, nap: SOURCE_NAP_TAB };
  var grids = {};
  for (var key in names) {
    grids[key] = readSourceGrid_(source, names[key], widestColsFor_(key));
  }
  return grids;
}

function widestColsFor_(key) {
  var widest = 0;
  for (var i = 0; i < SOURCE_IMPORTS.length; i++) {
    if (SOURCE_IMPORTS[i].source === key && SOURCE_IMPORTS[i].cols > widest) {
      widest = SOURCE_IMPORTS[i].cols;
    }
  }
  return widest;
}

/**
 * The source tab as a 2-D array, row 2 down, no header. Columns are fixed at `cols` so a stray value
 * in a far-away cell cannot widen the read.
 */
function readSourceGrid_(source, tabName, cols) {
  var sheet = source.getSheetByName(tabName);
  if (!sheet) throw new Error('source tab "' + tabName + '" does not exist');

  var lastRow = sheet.getLastRow();
  if (lastRow < 2 || cols < 1) return [];

  return sheet.getRange(2, 1, lastRow - 1, cols).getValues();
}

/** Filter and sort one source grid exactly as the old QUERY did, then trim to the tab's width. */
function selectSourceRows_(grid, spec) {
  var picked = [];
  for (var i = 0; i < grid.length; i++) {
    var row = grid[i];
    if (!rowMatches_(row, spec)) continue;
    /* Copy, so sorting one destination can never reorder the shared source array. */
    picked.push(spec.cols >= row.length ? row.slice() : row.slice(0, spec.cols));
  }

  if (spec.orderBy && spec.orderBy.length) {
    picked.sort(function (a, b) {
      for (var k = 0; k < spec.orderBy.length; k++) {
        var cmp = compareSourceCells_(a[spec.orderBy[k] - 1], b[spec.orderBy[k] - 1]);
        if (cmp !== 0) return cmp;
      }
      return 0;
    });
  }
  return picked;
}

/** The same test the QUERY's `where` clause made: type label, then the issue in column L. */
function rowMatches_(row, spec) {
  if (normalizeSourceCell_(row[SOURCE_TYPE_COL - 1]) !== spec.type) return false;
  if (!spec.issues) return true;

  var issue = normalizeSourceCell_(row[SOURCE_ISSUE_COL - 1]);
  for (var i = 0; i < spec.issues.length; i++) {
    if (issue === spec.issues[i]) return true;
  }
  return false;
}

function normalizeSourceCell_(value) {
  return String(value === null || value === undefined ? '' : value).trim().toUpperCase();
}

/**
 * Order key with the type in front, so a number never compares as text against a date and a blank is
 * always last. QUERY's own collation is not documented; this only has to be stable and sensible.
 */
function compareSourceCells_(a, b) {
  var ka = sourceSortKey_(a);
  var kb = sourceSortKey_(b);
  if (ka === kb) return 0;
  return ka < kb ? -1 : 1;
}

function sourceSortKey_(value) {
  if (Object.prototype.toString.call(value) === '[object Date]' && !isNaN(value.getTime())) {
    return '0' + padSourceKey_(value.getTime());
  }
  if (typeof value === 'number' && isFinite(value)) {
    return '0' + padSourceKey_(value);
  }
  var text = normalizeSourceCell_(value);
  if (!text) return '2';

  /* A date column that arrives as TEXT must still sort by time. PH dates are MM/DD/YYYY, which is
     what the Sheets date parser reads for "12/10/2026 14:41:17"; a name or a ticket id does not
     parse and keeps the plain text key. */
  if (/\d/.test(text) && (/[\/\-]/.test(text))) {
    var parsed = new Date(text);
    if (!isNaN(parsed.getTime())) return '0' + padSourceKey_(parsed.getTime());
  }
  return '1' + text;
}

function padSourceKey_(n) {
  var s = '000000000000000' + Math.round(n);
  return s.slice(-15);
}

/* ---------------- writing ---------------- */

/**
 * Write the imported columns, then copy the helper formulas down.
 *
 * The clear comes first on purpose: the old IMPORTRANGE spills from A2, and Sheets refuses a write
 * that covers part of an array. Clearing the whole imported block removes the array in one move.
 */
function writeSourceRows_(sheet, rows, spec) {
  var oldLast = sheet.getLastRow();
  var clearRows = Math.max(oldLast - 1, rows.length);
  if (clearRows > 0) {
    sheet.getRange(2, 1, clearRows, spec.cols).clearContent();
  }
  if (rows.length) {
    sheet.getRange(2, 1, rows.length, spec.cols).setValues(rows);
  }
  fillHelperFormulas_(sheet, rows.length, spec.helpers);
}

/**
 * Copy row 2's helper formula down the block in R1C1 form.
 *
 * R1C1 is the point: the same string lands on every row and each copy points at its own row, which is
 * what `=EXTRACT_OLT(I2)` means on row 5. A formula that does not exist on row 2 is skipped — the
 * column is either written by another trigger (OLT aging, Backbone links) or not used at all.
 */
function fillHelperFormulas_(sheet, rowCount, helperCols) {
  if (!rowCount || !helperCols || !helperCols.length) return;

  for (var i = 0; i < helperCols.length; i++) {
    var col = helperCols[i];
    var template;
    try {
      template = sheet.getRange(2, col).getFormulaR1C1();
    } catch (err) {
      continue;
    }
    if (!template) continue;

    var block = [];
    for (var r = 0; r < rowCount; r++) block.push([template]);
    try {
      sheet.getRange(2, col, rowCount, 1).setFormulasR1C1(block);
    } catch (err) {
      Logger.log('source sync: helper fill failed on column ' + col + ': ' + err.message);
    }
  }
}

/* ---------------- small helpers ---------------- */

function digestOf_(text) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text,
                                      Utilities.Charset.UTF_8);
  var out = '';
  for (var i = 0; i < bytes.length; i++) {
    var b = (bytes[i] < 0 ? bytes[i] + 256 : bytes[i]).toString(16);
    out += b.length === 1 ? '0' + b : b;
  }
  return out;
}

function describeCounts_(counts) {
  var parts = [];
  for (var tab in counts) parts.push(tab + '=' + counts[tab]);
  return parts.join(', ');
}

function newestDate_(rows) {
  var newest = newestTicketAt_(rows);
  return newest === null ? '-' : Utilities.formatDate(new Date(newest), 'Asia/Manila',
                                                    'MM/dd/yyyy HH:mm:ss');
}

/* The record diagnostics reads: what the last successful pass left in each tab. */
function sourceSyncStatus_(payloads) {
  var tabs = {};
  for (var i = 0; i < SOURCE_IMPORTS.length; i++) {
    var spec = SOURCE_IMPORTS[i];
    var rows = payloads[spec.tab] || [];
    tabs[spec.tab] = { rows: rows.length, newestAt: newestTicketAt_(rows) };
  }
  return { at: Date.now(), tabs: tabs };
}

/** The newest ticket date (column N) in a set of rows, in ms, or null when none parses. */
function newestTicketAt_(rows) {
  var newest = null;
  for (var i = 0; i < rows.length; i++) {
    var t = sourceCellTime_(rows[i][SOURCE_DATE_COL - 1]);
    if (t !== null && (newest === null || t > newest)) newest = t;
  }
  return newest;
}

/** A date cell as ms: a real Date, a Sheets serial number, or an MM/DD/YYYY string. */
function sourceCellTime_(value) {
  if (Object.prototype.toString.call(value) === '[object Date]') {
    return isNaN(value.getTime()) ? null : value.getTime();
  }
  if (typeof value === 'number' && isFinite(value) && value > 1 && value < 100000) {
    return Math.round((value - 25569) * 86400000);      // a Sheets date serial
  }
  var text = normalizeSourceCell_(value);
  if (!text || !/\d/.test(text) || !/[\/\-]/.test(text)) return null;
  var parsed = new Date(text);
  return isNaN(parsed.getTime()) ? null : parsed.getTime();
}

