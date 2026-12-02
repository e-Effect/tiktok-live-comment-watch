import test from "node:test";
import assert from "node:assert/strict";
import {AttentionAlerts} from "../lib/attention-alerts.js";

test("reserved handle alerts on first observation only in its stream; no nickname match",()=>{
  const a=new AttentionAlerts(), person={userId:"123",uniqueId:"@NewUser"};
  a.handles.add("host:newuser");
  const accept=(p,t,scope)=>a.accept("session",p,t,t,"live",scope);
  assert.equal(accept(person,100,"other"),null);
  assert.equal(accept({...person,uniqueId:"other",nickname:"NewUser"},100,"host"),null);
  assert.equal(accept(person,100,"host").expiresAt,10100);
  assert.equal(accept(person,200,"host"),null);
  assert.equal(accept(person,10200,"host").expiresAt,15200);
  assert.equal(a.active("session",10300).length,1);
  a.handles.clear();assert.equal(a.active("session",10300).length,0);
});
