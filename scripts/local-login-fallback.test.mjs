import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { handle, start } from "./local-claude.mjs";

test("only a same-origin request for the live attempt is forwarded and offline clears it", async () => {
  const messages = [];
  const child = new EventEmitter();
  child.connected = true;
  child.send = (value,done) => { messages.push(value); done?.(); };
  const origin = "http://127.0.0.1:54000";
  const env = process.env.GIZMON_NO_OPEN;
  process.env.GIZMON_NO_OPEN = "1";
  try {
    start(origin,()=>child);
    const {token} = messages[0];
    const attempt = "local-test-attempt";
    child.emit("message",{token,authAttempt:attempt});
    const code = "sample-token#sample-state";
    const post = async (requestOrigin, data) => {
      const body = JSON.stringify(data);
      return handle(new Request(origin+"/api/live-lab/auth",{method:"POST",body,
        headers:{"Content-Type":"application/json",Origin:requestOrigin,"Content-Length":Buffer.byteLength(body)}}));
    };
    assert.equal((await post("https://elsewhere.invalid",{attempt,code})).status,403);
    assert.equal((await post(origin,{attempt:"stale",code})).status,409);
    assert.equal((await post(origin,{attempt,code:code+"\n123"})).status,400);
    const accepted = await post(origin,{attempt,code});
    assert.equal(accepted.status,202);
    assert.equal(accepted.headers.get("Cache-Control"),"no-store");
    assert.deepEqual(await accepted.json(),{});
    assert.equal((await post(origin,{attempt,code})).status,409);
    assert.deepEqual(messages,[{token},{token,authAttempt:attempt,code}]);
    child.emit("exit",1);
    const state = await (await handle(new Request(origin+"/api/live-lab"))).json();
    assert.deepEqual(state.auth,{status:"offline"});
    assert.equal(state.online,false);
  } finally {
    if (env == null) delete process.env.GIZMON_NO_OPEN;
    else process.env.GIZMON_NO_OPEN = env;
  }
});
