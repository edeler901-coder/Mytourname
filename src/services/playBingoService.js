const crypto=require("crypto");
const {creditHouse,HOUSE_PER_CARTELA,PRIZE_PER_CARTELA}=require("../routes/playBingoRoutes");
const ROOT="playBingo",LOBBY=ROOT+"/lobby/current",ACTIVE=ROOT+"/activeMatches",LEASE=ROOT+"/worker/lease",LEASE_MS=60000,DRAW_MS=4000;
async function refundPlayer(db,id,playerId){await db.ref("players/"+playerId).transaction(a=>{if(!a?.playBingoDebits?.[id])return a;a.playBingoRefunds=a.playBingoRefunds||{};if(a.playBingoRefunds[id])return a;const d=a.playBingoDebits[id];a[d.wallet]=Number(a[d.wallet]||0)+Number(d.amount||0);a.playBingoRefunds[id]={amount:Number(d.amount||0),wallet:d.wallet,refundedAt:Date.now()};delete a.playBingoDebits[id];if(a.transactions)delete a.transactions["play-bingo-stake-"+id];return a})}
async function acquire(db,owner){const now=Date.now(),r=await db.ref(LEASE).transaction(x=>{if(x&&Number(x.expiresAt||0)>now&&x.owner!==owner)return;return{owner,acquiredAt:x?.owner===owner?x.acquiredAt:now,heartbeatAt:now,expiresAt:now+LEASE_MS}});return r.committed&&r.snapshot.val()?.owner===owner}
async function renew(db,owner){const now=Date.now(),r=await db.ref(LEASE).transaction(x=>{if(!x||x.owner!==owner)return;x.heartbeatAt=now;x.expiresAt=now+LEASE_MS;return x});return r.committed&&r.snapshot.val()?.owner===owner}
async function release(db,owner){await db.ref(LEASE).transaction(x=>x?.owner===owner?null:undefined)}
async function processCountdown(db){
  // Do not depend on lobby/current to discover a match. The match record is
  // authoritative; scan it so a stale or missing lobby pointer cannot strand it.
  const matches=(await db.ref(ROOT+"/matches").once("value")).val()||{};
  for(const [id,m] of Object.entries(matches)){
   if(!m||m.info?.matchId!==id||!m.state)continue;
   const ref=db.ref(ROOT+"/matches/"+id);
   if(m.state.status==="inprogress"){
    await db.ref(ACTIVE+"/"+id).set(true);
    await db.ref(LOBBY).transaction(x=>x?.matchId===id?null:undefined);
    continue;
   }
   if(m.state.status==="resetting"){
    for(const [playerId,p] of Object.entries(m.participants||{}))if(p.debited)await refundPlayer(db,id,playerId);
    await db.ref(ROOT+"/history/"+id).set({matchId:id,status:"cancelled",completedAt:Date.now(),playerCount:Object.keys(m.participants||{}).length});
    await db.ref(ACTIVE+"/"+id).remove();
    await db.ref(LOBBY).transaction(x=>x?.matchId===id?null:undefined);
    continue;
   }
   if(m.state.status!=="countdown"||Date.now()<Number(m.state.countdownEndsAt||0))continue;
   let total=0,notEnough=false;
   const r=await ref.transaction(x=>{
    notEnough=false;total=0;
    if(!x||x.info?.matchId!==id||x.state?.status!=="countdown"||Date.now()<Number(x.state.countdownEndsAt||0))return;
    const players=Object.values(x.participants||{});
    if(players.length<2){
     x.state.status="waiting";x.state.countdownEndsAt=null;notEnough=true;return x;
    }
    total=players.reduce((n,p)=>n+(p.boardNumbers||[]).length,0);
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
    const saved=r.snapshot.val();
    if(saved?.state?.status==="inprogress"){
     await db.ref(ACTIVE+"/"+id).set(true);
     console.info("[PB_WORKER_MATCH_TRACE]",JSON.stringify({matchId:id,event:"started",playerCount:Object.keys(saved.participants||{}).length,totalCartelas:total}));
     await db.ref(LOBBY).transaction(x=>x?.matchId===id?null:undefined);
    }else if(notEnough){
     console.info("[PB_WORKER_MATCH_TRACE]",JSON.stringify({matchId:id,event:"returned_to_waiting",playerCount:Object.keys(saved?.participants||{}).length}));
     await db.ref(LOBBY).transaction(x=>x?.matchId===id?{...x,status:"waiting",countdownEndsAt:null}:undefined);
    }
   }
  }
}
async function drawNextNumber(db){const active=(await db.ref(ACTIVE).once("value")).val()||{};for(const id of Object.keys(active)){const ref=db.ref(ROOT+"/matches/"+id),r=await ref.transaction(m=>{if(!m||m.state.status!=="inprogress")return;const now=Date.now();if(now-Number(m.state.lastCallAt||0)<DRAW_MS)return;const called=m.calledNumbers||[],left=Array.from({length:75},(_,i)=>i+1).filter(n=>!called.includes(n));if(!left.length){m.state.status="completed";m.state.completedAt=now;m.state.winner=null;return m}const n=left[Math.floor(Math.random()*left.length)];m.calledNumbers=[...called,n];m.state.currentCall=n;m.state.lastCallAt=now;return m});const m=r.snapshot.val();if(r.committed&&m?.state?.status==="completed"){await creditHouse(db,id);await db.ref(ROOT+"/history/"+id).set({matchId:id,status:"completed",winner:null,winningPrize:0,prizePool:Number(m.state.prizePool||0),houseAmount:Number(m.state.houseAmount||0),completedAt:m.state.completedAt,playerCount:Object.keys(m.participants||{}).length});await db.ref(ACTIVE+"/"+id).remove()}}}async function withWorkerLease(db,owner,work){if(!await acquire(db,owner))return;let renewing=false;const heartbeat=setInterval(async()=>{if(renewing)return;renewing=true;try{if(!await renew(db,owner))console.error("Play Bingo worker lease ownership was lost:",owner)}catch(e){console.error("Play Bingo worker lease renewal failed:",e)}finally{renewing=false}},10000);try{await work()}finally{clearInterval(heartbeat);await release(db,owner)}}
async function startPendingMatch(db,owner="pb-"+crypto.randomBytes(12).toString("hex")){await withWorkerLease(db,owner,async()=>{await processCountdown(db);await drawNextNumber(db)})}
function startPlayBingoWorker(db){let busy=false;const owner="pb-worker-"+crypto.randomBytes(12).toString("hex");setInterval(async()=>{if(busy)return;busy=true;try{await withWorkerLease(db,owner,async()=>{await processCountdown(db);await drawNextNumber(db)})}catch(e){console.error("Play Bingo worker error:",e)}finally{busy=false}},1000);console.log("Play Bingo worker started with renewable lease.")}
module.exports={startPlayBingoWorker,startPendingMatch,drawNextNumber,refundPlayer};