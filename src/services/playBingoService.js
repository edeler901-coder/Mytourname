const crypto=require("crypto");
const {creditHouse,HOUSE_PER_CARTELA,PRIZE_PER_CARTELA}=require("../routes/playBingoRoutes");
const ROOT="playBingo",LOBBY=ROOT+"/lobby/current",ACTIVE=ROOT+"/activeMatches",LEASE=ROOT+"/worker/lease",LEASE_MS=60000,DRAW_MS=4000;
async function refundPlayer(db,id,playerId){await db.ref("players/"+playerId).transaction(a=>{if(!a?.playBingoDebits?.[id])return a;a.playBingoRefunds=a.playBingoRefunds||{};if(a.playBingoRefunds[id])return a;const d=a.playBingoDebits[id];a[d.wallet]=Number(a[d.wallet]||0)+Number(d.amount||0);a.playBingoRefunds[id]={amount:Number(d.amount||0),wallet:d.wallet,refundedAt:Date.now()};delete a.playBingoDebits[id];if(a.transactions)delete a.transactions["play-bingo-stake-"+id];return a})}
async function acquire(db,owner){const now=Date.now(),r=await db.ref(LEASE).transaction(x=>{if(x&&Number(x.expiresAt||0)>now&&x.owner!==owner)return;return{owner,acquiredAt:x?.owner===owner?x.acquiredAt:now,heartbeatAt:now,expiresAt:now+LEASE_MS}});return r.committed&&r.snapshot.val()?.owner===owner}
async function renew(db,owner){const now=Date.now(),r=await db.ref(LEASE).transaction(x=>{if(!x||x.owner!==owner)return;x.heartbeatAt=now;x.expiresAt=now+LEASE_MS;return x});return r.committed&&r.snapshot.val()?.owner===owner}
async function release(db,owner){await db.ref(LEASE).transaction(x=>x?.owner===owner?null:undefined)}
async function processCountdown(db){
  const l=(await db.ref(LOBBY).once("value")).val();
  if(!l?.matchId)return;
  const ref=db.ref(ROOT+"/matches/"+l.matchId),m=(await ref.once("value")).val();
  if(!m)return;
  if(m.state.status==="inprogress"){
   await db.ref(ACTIVE+"/"+m.info.matchId).set(true);
   await db.ref(LOBBY).transaction(x=>x?.matchId===m.info.matchId?null:undefined);
   return;
  }
  if(m.state.status==="countdown"&&(Object.values(m.participants||{}).some(p=>p.debited!==true)||Object.values(m.participants||{}).some(p=>Object.keys(p.pendingCartelas||{}).length>0)))return;
  if(m.state.status==="resetting"){
   for(const [id,p] of Object.entries(m.participants||{}))if(p.debited)await refundPlayer(db,m.info.matchId,id);
   await db.ref(ROOT+"/history/"+m.info.matchId).set({matchId:m.info.matchId,status:"cancelled",completedAt:Date.now(),playerCount:Object.keys(m.participants||{}).length});
   await db.ref(LOBBY).transaction(x=>x?.matchId===m.info.matchId?null:undefined);
   return;
  }
  if(m.state.status!=="countdown"||Date.now()<Number(m.state.countdownEndsAt||0))return;
  const ps=Object.values(m.participants||{}).filter(p=>p.debited===true);
  if(ps.length<2){
   const reset=await ref.transaction(x=>{
    if(!x||x.state.status!=="countdown"||Date.now()<Number(x.state.countdownEndsAt||0))return;
    const participants=Object.values(x.participants||{});
    if(participants.some(p=>p.debited!==true)||participants.some(p=>Object.keys(p.pendingCartelas||{}).length>0))return;
    if(participants.filter(p=>p.debited===true).length>=2)return;
    x.state.status="resetting";x.state.resetAt=Date.now();return x;
   });
   if(reset.committed)await db.ref(LOBBY).transaction(x=>x?.matchId===m.info.matchId?{...x,status:"resetting"}:undefined);
   return;
  }
  let total=0;
  const r=await ref.transaction(x=>{
   if(!x||x.state.status!=="countdown"||Date.now()<Number(x.state.countdownEndsAt||0)||Object.values(x.participants||{}).some(p=>p.debited!==true)||Object.values(x.participants||{}).some(p=>Object.keys(p.pendingCartelas||{}).length>0))return;
   const readyPlayers=Object.values(x.participants||{}).filter(p=>p.debited===true);
   if(readyPlayers.length<2)return;
   total=readyPlayers.reduce((n,p)=>n+(p.boardNumbers||[]).length,0);
   x.state.status="inprogress";
   x.state.startedAt=Date.now();
   x.state.lastCallAt=Date.now();
   x.state.prizePool=total*PRIZE_PER_CARTELA;
   x.state.houseAmount=total*HOUSE_PER_CARTELA;
   x.state.totalCartelas=total;
   x.calledNumbers=[];
   return x;
  });
  if(r.committed){
   await db.ref(ACTIVE+"/"+m.info.matchId).set(true);
   await db.ref(LOBBY).transaction(x=>x?.matchId===m.info.matchId?null:undefined);
  }
}
async function drawNextNumber(db){const active=(await db.ref(ACTIVE).once("value")).val()||{};for(const id of Object.keys(active)){const ref=db.ref(ROOT+"/matches/"+id),r=await ref.transaction(m=>{if(!m||m.state.status!=="inprogress")return;const now=Date.now();if(now-Number(m.state.lastCallAt||0)<DRAW_MS)return;const called=m.calledNumbers||[],left=Array.from({length:75},(_,i)=>i+1).filter(n=>!called.includes(n));if(!left.length){m.state.status="completed";m.state.completedAt=now;m.state.winner=null;return m}const n=left[Math.floor(Math.random()*left.length)];m.calledNumbers=[...called,n];m.state.currentCall=n;m.state.lastCallAt=now;return m});const m=r.snapshot.val();if(r.committed&&m?.state?.status==="completed"){await creditHouse(db,id);await db.ref(ROOT+"/history/"+id).set({matchId:id,status:"completed",winner:null,winningPrize:0,prizePool:Number(m.state.prizePool||0),houseAmount:Number(m.state.houseAmount||0),completedAt:m.state.completedAt,playerCount:Object.keys(m.participants||{}).length});await db.ref(ACTIVE+"/"+id).remove()}}}async function withWorkerLease(db,owner,work){if(!await acquire(db,owner))return;let renewing=false;const heartbeat=setInterval(async()=>{if(renewing)return;renewing=true;try{if(!await renew(db,owner))console.error("Play Bingo worker lease ownership was lost:",owner)}catch(e){console.error("Play Bingo worker lease renewal failed:",e)}finally{renewing=false}},10000);try{await work()}finally{clearInterval(heartbeat);await release(db,owner)}}
async function startPendingMatch(db,owner="pb-"+crypto.randomBytes(12).toString("hex")){await withWorkerLease(db,owner,async()=>{await processCountdown(db);await drawNextNumber(db)})}
function startPlayBingoWorker(db){let busy=false;const owner="pb-worker-"+crypto.randomBytes(12).toString("hex");setInterval(async()=>{if(busy)return;busy=true;try{await withWorkerLease(db,owner,async()=>{await processCountdown(db);await drawNextNumber(db)})}catch(e){console.error("Play Bingo worker error:",e)}finally{busy=false}},1000);console.log("Play Bingo worker started with renewable lease.")}
module.exports={startPlayBingoWorker,startPendingMatch,drawNextNumber,refundPlayer};