import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export function localDatabase(file, stackSources = []) {
  // Tests pass nothing and get a throwaway DB; the preview passes a file so threads survive restarts.
  const sqlite = new DatabaseSync(file ?? ":memory:");
  const journal=JSON.parse(readFileSync(new URL("../drizzle/meta/_journal.json",import.meta.url),"utf8"));
  for (const {tag} of journal.entries) {
    const name=tag+".sql";
    try {
      sqlite.exec(readFileSync(new URL("../drizzle/" + name, import.meta.url), "utf8"));
    } catch (error) {
      // shortcut: an existing file just skips duplicate tables; move to a migration ledger when the schema starts changing.
      if (!/already exists|duplicate column name: owner/i.test(error.message)) throw error;
    }
  }
  // A worktree may already have its own chats. Copy missing entries only.
  for (const source of new Set(stackSources)) {
    if (!existsSync(source) || resolve(source) === resolve(file)) continue;
    const previous = new DatabaseSync(source, {readOnly:true});
    try {
      const rows = previous.prepare("SELECT id,revision,payload FROM question_records WHERE owner=? AND revision>0").all("local-preview-user");
      const insert = sqlite.prepare("INSERT INTO question_records(owner,id,revision,payload) VALUES(?,?,?,?) ON CONFLICT(owner,id) DO UPDATE SET revision=excluded.revision,payload=excluded.payload WHERE question_records.revision=0");
      sqlite.exec("BEGIN");
      try {
        for (const row of rows) insert.run("local-preview-user",row.id,row.revision,row.payload);
        sqlite.exec("COMMIT");
      } catch (error) { sqlite.exec("ROLLBACK"); throw error; }
    } finally { previous.close(); }
  }
  const runSync=Symbol("runSync");
  return {
    close: () => sqlite.close(),
    async batch(statements){
      sqlite.exec("BEGIN");
      try{
        const results=statements.map(statement=>statement[runSync]());
        sqlite.exec("COMMIT");
        return results;
      }catch(error){sqlite.exec("ROLLBACK");throw error;}
    },
    prepare(query) {
      const statement = sqlite.prepare(query);
      const operations = (params) => ({
        first: async () => statement.get(...params) ?? null,
        all: async () => ({ results: statement.all(...params) }),
        run: async () => ({ meta: { changes: statement.run(...params).changes } }),
        [runSync]: () => ({ meta: { changes: statement.run(...params).changes } })
      });
      return { ...operations([]), bind: (...params) => operations(params) };
    }
  };
}
