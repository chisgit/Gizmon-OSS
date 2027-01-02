const registry = Object.freeze({
  detail: {label:"Default detail", type:"choice", value:"brief", choices:{brief:"Brief",context:"Open context",deep:"Open context and deeper notes"}},
  reminder: {label:"Compaction reminder", type:"choice", value:"manual", choices:{manual:"Only when I open the draft",threshold:"Remind me when draft grows"}},
  threshold: {label:"Remind at this many draft blocks", type:"number", value:8, min:2, max:24, enabledBy:"reminder", enabledValue:"threshold"},
  tags: {label:"Keep tags", type:"tags", value:["Decision","Rule","Evidence"]}
});
function settingsDefaults() {
  return Object.fromEntries(Object.entries(registry).map(([key, rule]) => [key, Array.isArray(rule.value) ? [...rule.value] : rule.value]));
}
function validSettings(raw) {
  if (!raw || typeof raw !== "object") throw new TypeError("Settings are missing.");
  const values = {};
  for (const [key, rule] of Object.entries(registry)) {
    const v = raw[key];
    if (rule.type === "choice" && typeof v === "string" && Object.hasOwn(rule.choices, v)) values[key] = v;
    else if (rule.type === "number" && Number.isInteger(v) && v >= rule.min && v <= rule.max) values[key] = v;
    else if (rule.type === "tags" && Array.isArray(v) && v.length >= 1 && v.length <= 8 &&
      v.every(x=>typeof x==="string" && x.trim().length>=1 && x.trim().length<=28) &&
      new Set(v.map(x=>x.trim().toLowerCase())).size===v.length) values[key]=v.map(x=>x.trim());
    else throw new RangeError("Check " + rule.label.toLowerCase() + ".");
  }
  return values;
}
