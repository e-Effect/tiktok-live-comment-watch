import {randomUUID} from 'node:crypto';

// Credits only exist for the active display. Never send identities or comment text.
const meters=new WeakMap();
export function credit(lease,uid,points,now=Date.now()){
  if(!lease?.remember||lease.until<=now||!Number.isFinite(points)||points<=0)return;
  let m=meters.get(lease);
  if(!m)meters.set(lease,m={users:new Map(),pending:0});
  let user=m.users.get(uid);
  if(!user){
    if(m.users.size>=3000)m.users.delete(m.users.keys().next().value);
    m.users.set(uid,user={at:now,left:5});
  }
  user.left=Math.min(5,user.left+Math.max(0,now-user.at)/15000);
  user.at=now;
  const amount=Math.min(points,user.left);
  user.left-=amount;
  m.pending=Math.min(12,m.pending+amount);
}
export function collect(lease){
  const m=meters.get(lease);
  if(!m?.pending)return;
  const points=m.pending;
  m.pending=0;
  return {id:randomUUID(),points};
}
