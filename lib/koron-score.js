// Approved friendship curves. Input: one row per active JST day, oldest first.
export const defaults={
 weights:[[40,25,25,5,3,2],[25,30,35,5,2,3],[15,50,20,10,3,2],[10,50,25,10,3,2],[80,5,5,0,10,0],[50,15,25,0,5,5],[30,20,15,5,0,30],[20,15,45,5,5,10]],
 base:[[40,35,25],[30,50,20],[20,30,30,20]],
 heart:[10,15,10,15,5,5,10,5],speed:100
}
const growth=[[0,0],[1,5],[2,8],[3,12],[5,18],[10,28],[20,40],[30,50],[50,65],[75,75],[100,85],[150,95],[200,100]]
const coins=[[0,0],[1,1],[10,3],[100,10],[500,20],[1000,30],[3000,45],[5000,55],[10000,65],[30000,78],[50000,85],[100000,92],[300000,97],[500000,99],[1000000,100]]
const freq=[[0,0],[1,5],[2,15],[3,25],[5,45],[7,60],[10,75],[12,83],[15,92],[18,98],[20,100]]
const chat=[[0,0],[1,3],[5,10],[10,20],[30,35],[50,45],[100,60],[300,75],[500,85],[1000,92],[3000,97],[5000,100]]
function curve(n,points){
 for(let i=1;i<points.length;i++){
  const [x,y]=points[i-1],[end,val]=points[i]
  if(n<=end)return y+(val-y)*(n-x)/(end-x)
 }
 return 100
}
const limit=x=>Math.min(100,Math.max(0,x))
const mix=(values,w)=>values.reduce((sum,x,i)=>sum+x*w[i]/100,0)
export const day=ms=>Math.floor((ms+9*3600000)/86400000)

export function evaluate(days,rows){
 const cfg=defaults,now=days.at(-1),recent=new Set(days.slice(-20))
 const visits=new Set(),hearts=new Set(),gifts=new Set(),talk=new Set()
 let total=0,last=0,comments=0,lastChat=0,calls=0,likes=0,minutes=0
 // Outcomes are not observable from a gift or a birthday registration.
 const wins=0,misses=0,birthday=0
 for(const r of rows){
  const d=r.day
  visits.add(d)
  if(r.coins){total+=r.coins;if(d>now-30)last+=r.coins;if(recent.has(d))gifts.add(d)}
  if(r.heart)hearts.add(d)
  if(r.comments){comments+=r.comments;if(recent.has(d))lastChat+=r.comments;talk.add(d)}
  calls+=r.calls
  likes+=r.likes
  minutes+=r.duration/60000
 }
 let streak=0
 for(let i=days.length-1;i>=0&&visits.has(days[i]);i--)streak++
 const n=visits.size,recentVisits=[...recent].filter(d=>visits.has(d)).length
 const components=[[curve(total,coins),curve(last,coins),5*gifts.size],
  [curve(n,growth),curve(recentVisits,freq),curve(streak,freq)],
  [curve(comments,chat),curve(lastChat,chat),curve(talk.size,freq),curve(calls,chat)]]
 const base=components.map((v,i)=>mix(v,cfg.base[i]))
 base.push(limit(minutes/6),limit(likes/100),limit((wins+misses)*3+wins*15+birthday*10))
 const age=n*cfg.speed/100,normal=Math.round(curve(age,growth))
 const caps=[normal,normal,normal,normal,100,Math.min(100,normal+35),Math.min(100,normal+15),Math.min(100,normal+25)]
 const values=cfg.weights.map((w,i)=>{
  const h=Math.round(cfg.heart[i]*Math.min(1,hearts.size/20))
  const earned=Math.round(mix(base,w)),auto=Math.min(caps[i],earned+h)
  return auto
 })
 return {values,streak,visits:n,hearts:hearts.size,minutes,likes,total,comments,calls,asOf:now}
}
