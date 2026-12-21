import { DatabaseSync } from 'node:sqlite';

// An unnamed SQLite database is private to this worker and disappears on
// close. Only the PostgreSQL ledger holds durable data.
export function createLocalLedger() {
  const db=new DatabaseSync('');
  db.exec(`PRAGMA cache_size=-12288; PRAGMA temp_store=FILE;
    CREATE TABLE p(id TEXT PRIMARY KEY,needle TEXT,first_us INTEGER,last_us INTEGER,
      followers INTEGER,following INTEGER,blocked INTEGER,attention INTEGER,welcome INTEGER) WITHOUT ROWID;
    CREATE TABLE s(id TEXT,host TEXT,first_us INTEGER,last_us INTEGER,visits INTEGER,comments INTEGER,
      gifts INTEGER,coins INTEGER,shares INTEGER,needle TEXT,followers INTEGER,following INTEGER,
      blocked INTEGER,attention INTEGER,welcome INTEGER, PRIMARY KEY(id,host)) WITHOUT ROWID;`);
  const insert=db.prepare('INSERT INTO p VALUES (?,?,?,?,?,?,?,?,?)');
  // Profile batches precede stats. Refreshes replace both for each changed ID.
  // Copy filter fields once instead of probing the profile tree for every hit.
  const stats=db.prepare(`INSERT INTO s SELECT id,?,?,?,?,?,?,?,?,needle,followers,following,
    blocked,attention,welcome FROM p WHERE id=?
    ON CONFLICT(id,host) DO UPDATE SET first_us=min(s.first_us,excluded.first_us),
      last_us=max(s.last_us,excluded.last_us), visits=s.visits+excluded.visits,
      comments=s.comments+excluded.comments, gifts=s.gifts+excluded.gifts,
      coins=s.coins+excluded.coins,shares=s.shares+excluded.shares`);
  const remove=db.prepare('DELETE FROM p WHERE id=?');
  const removeStats=db.prepare('DELETE FROM s WHERE id=?');
  function apply(ids,profiles,totals) {
    db.exec('BEGIN');
    try {
      for(const id of ids){ remove.run(id); removeStats.run(id); }
      for(const row of profiles)insert.run(...row);
      for(const [id,...row] of totals)stats.run(...row,id);
      db.exec('COMMIT');
    } catch(error){ db.exec('ROLLBACK'); throw error; }
  }

  function page(o) {
    const flags=[],args=[];
    if(o.ceiling){
      flags.push((o.ceiling.column==='profile_follower_count'?'followers':'following')+'<=?');
      args.push(o.ceiling.max);
    } else if(o.search){flags.push('instr(needle,?)>0');args.push(o.search);}
    if(o.blocked==='blocked'||o.blocked==='unblocked')flags.push('blocked='+(o.blocked==='blocked'?1:0));
    for(const field of ['attention','welcome']){
      if(['yes','no'].includes(o[field]))flags.push(field+'='+(o[field]==='yes'?1:0));
    }
    const conditions=[];
    for(const [key,column] of [['giftExperience','gifts'],['commentExperience','comments']]){
      if(['yes','no'].includes(o[key]))conditions.push(column+(o[key]==='yes'?'>0':'=0'));
    }
    if(o.classification==='lurker'||o.classification==='non_lurker'){
      conditions.push((o.classification==='lurker'?'':'NOT ')+'(visits>=5 AND comments*2<visits AND coins<10*visits)');
    }
    const metric=['visits','comments','coins','shares','gifts'].includes(o.sort);
    const profileOnly=o.profileOrder;
    const sort=metric?o.sort:o.sort==='first_seen'?'first_us':o.sort==='lurker'?
      'CAST((visits*1000+(10+10*comments+coins)/2)/(10+10*comments+coins) AS INTEGER)':'last_us';
    const base='SELECT * FROM p'+(flags.length?' WHERE '+flags.join(' AND '):'');
    let source=base;
    if(o.username) {
      source='SELECT * FROM s WHERE '+[...flags,'host=?'].join(' AND ');
      args.push(o.username);
    } else if(!profileOnly){
      source=`SELECT p.id,coalesce(min(s.first_us),p.first_us) AS first_us,coalesce(max(s.last_us),p.last_us) AS last_us,
        coalesce(sum(visits),0) AS visits,coalesce(sum(comments),0) AS comments,coalesce(sum(gifts),0) AS gifts,
        coalesce(sum(coins),0) AS coins,coalesce(sum(shares),0) AS shares
        FROM (${base}) p LEFT JOIN s ON s.id=p.id GROUP BY p.id`;
    }
    const from=`FROM (${source}) ${conditions.length?'WHERE '+conditions.join(' AND '):''}`;
    // Avoid spooling hundreds of thousands of rows for a window count.
    const direct=o.username||profileOnly;
    const query=`SELECT id${direct?'':',count(*) OVER() AS total'} ${from}
      ORDER BY ${sort} ${o.direction==='ASC'?'ASC':'DESC'},last_us DESC,id LIMIT ? OFFSET ?`;
    const rows=db.prepare(query).all(...args,o.limit,o.offset);
    if(direct) return {ids:rows.map(row=>row.id),total:rows.length<o.limit && (rows.length||!o.offset)
      ?o.offset+rows.length:db.prepare('SELECT count(*) AS n '+from).get(...args).n};
    return {ids:rows.map(row=>row.id),total:rows[0]?.total??(o.offset?null:0)};
  }
  return {apply,page,close:()=>db.close()};
}
