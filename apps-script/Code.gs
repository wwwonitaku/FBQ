/** Google Sheets bridge for the social task marketplace. Tabs: Account, Tasks, Submissions, Ledger. */
const SHEET_ID = 'REPLACE_WITH_SPREADSHEET_ID';
const API_SECRET = 'REPLACE_WITH_LONG_RANDOM_SECRET';
const TABS = {
  accounts: ['Account', ['uid','username','password','name','balance','locked','banned','banReason','timestamp']],
  tasks: ['Tasks', ['id','uid','title','url','action','reward','slots','durationHours','createdAt','expiresAt','status','updatedAt']],
  submissions: ['Submissions', ['id','taskId','wid','status','evidence','note','createdAt','completedAt','disputeReason','disputedAt','resolvedAt','reason']],
  ledger: ['Ledger', ['id','uid','type','amount','taskId','submissionId','createdAt']]
};
function doGet(e) {
  try { checkKey_(e); const ss = SpreadsheetApp.openById(SHEET_ID), data = {}; Object.keys(TABS).forEach(k => data[k] = read_(ss, k)); return json_({ok:true,...data}); }
  catch (err) { return json_({ok:false,error:String(err.message || err)}); }
}
function doPost(e) {
  try {
    checkKey_(e); const payload = JSON.parse((e.postData && e.postData.contents) || '{}');
    const ss = SpreadsheetApp.openById(SHEET_ID), result = {};
    Object.keys(TABS).forEach(k => result[k] = appendUnique_(ss, k, Array.isArray(payload[k]) ? payload[k] : []));
    return json_({ok:true,saved:result});
  } catch (err) { return json_({ok:false,error:String(err.message || err)}); }
}
function checkKey_(e) { if (String(e.parameter.key || '') !== API_SECRET) throw new Error('Unauthorized'); }
function sheet_(ss, key) {
  const [name, headers] = TABS[key]; let sh = ss.getSheetByName(name); if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) sh.getRange(1,1,1,headers.length).setValues([headers]);
  const aliases = { accounts: {createdAt:'timestamp'}, tasks: {ownerUid:'uid'}, submissions: {workerUid:'wid'} }[key] || {};
  const existing = sh.getRange(1,1,1,Math.max(sh.getLastColumn(),headers.length)).getDisplayValues()[0];
  Object.keys(aliases).forEach(oldName => { const oldCol = existing.indexOf(oldName), newName = aliases[oldName]; if (oldCol >= 0 && !existing.includes(newName)) { sh.getRange(1,oldCol+1).setValue(newName); existing[oldCol] = newName; } });
  headers.forEach((h,i) => { if (!existing.includes(h)) sh.getRange(1,sh.getLastColumn()+1).setValue(h); });
  if (key === 'accounts' && sh.getLastRow() > 1) {
    const timeCol = existing.indexOf('timestamp') + 1;
    if (timeCol > 0) {
      const range = sh.getRange(2,timeCol,sh.getLastRow()-1,1), values = range.getValues(); let changed = false;
      values.forEach(row => { const value = row[0]; if (value && typeof value !== 'number') { const ms = value instanceof Date ? value.getTime() : Date.parse(String(value)); if (!isNaN(ms)) { row[0] = ms; changed = true; } } });
      if (changed) range.setValues(values);
    }
  }
  return sh;
}
function read_(ss,key) {
  const sh = sheet_(ss,key), headers = TABS[key][1]; if (sh.getLastRow() < 2) return [];
  const values = sh.getRange(1,1,sh.getLastRow(),sh.getLastColumn()).getValues(), actual = values[0].map(String);
  return values.slice(1).map(row => { const out = {}; headers.forEach(h => { const i = actual.indexOf(h); out[h] = i < 0 ? '' : row[i]; }); return out; }).filter(row => row[TABS[key][1][0]] !== '');
}
function appendUnique_(ss,key,items) {
  const sh = sheet_(ss,key), headers = TABS[key][1]; if (!items.length) return 0;
  const actual = sh.getRange(1,1,1,sh.getLastColumn()).getDisplayValues()[0].map(String), idHeader = headers[0], idCol = actual.indexOf(idHeader)+1;
  const ids = sh.getLastRow() < 2 ? [] : sh.getRange(2,idCol,sh.getLastRow()-1,1).getDisplayValues().flat().map(String);
  const known = new Map(ids.map((id,i) => [id, i+2])); const additions = [], updates = new Map();
  items.forEach(item => {
    const id = String(item[idHeader] || item.uid || ''); if (!id) return;
    const row = Array(sh.getLastColumn()).fill(''); headers.forEach(h => { const col = actual.indexOf(h); if (col >= 0) row[col] = item[h] == null ? '' : item[h]; });
    if (known.has(id)) updates.set(known.get(id), row); else { known.set(id, sh.getLastRow()+additions.length+1); additions.push(row); }
  });
  updates.forEach((row, rowNumber) => sh.getRange(rowNumber,1,1,sh.getLastColumn()).setValues([row]));
  if (additions.length) sh.getRange(sh.getLastRow()+1,1,additions.length,sh.getLastColumn()).setValues(additions);
  return additions.length;
}
function json_(value) { return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON); }
