const crypto=require("crypto");

const ROOT="playBingo";
const LOCK=ROOT+"/worker/transitionLock";
const LOCK_MS=60000;
const RETRY_MS=100;
const MAX_ATTEMPTS=100;

async function acquirePlayBingoTransitionLock(db){
  const owner="pb-transition-"+crypto.randomBytes(16).toString("hex");
  const ref=db.ref(LOCK);
  let acquired=false;

  for(let attempt=0;attempt<MAX_ATTEMPTS;attempt++){
    const now=Date.now();
    const result=await ref.transaction(current=>{
      if(current&&Number(current.expiresAt||0)>now&&current.owner!==owner)return;
      return{owner,acquiredAt:current?.owner===owner?current.acquiredAt:now,heartbeatAt:now,expiresAt:now+LOCK_MS};
    });
    if(result.committed&&result.snapshot.val()?.owner===owner){
      acquired=true;
      break;
    }
    await new Promise(resolve=>setTimeout(resolve,RETRY_MS));
  }

  if(!acquired)throw new Error("Play Bingo is busy. Please try again.");

  let released=false;
  const heartbeat=setInterval(async()=>{
    if(released)return;
    try{
      const now=Date.now();
      await ref.transaction(current=>{
        if(!current||current.owner!==owner)return;
        current.heartbeatAt=now;
        current.expiresAt=now+LOCK_MS;
        return current;
      });
    }catch(error){
      console.error("Play Bingo transition lock heartbeat failed:",error);
    }
  },10000);

  return async()=>{
    if(released)return;
    released=true;
    clearInterval(heartbeat);
    await ref.transaction(current=>current?.owner===owner?null:undefined);
  };
}

module.exports={acquirePlayBingoTransitionLock};
