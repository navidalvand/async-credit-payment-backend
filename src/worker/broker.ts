import amqp, { Channel, ConfirmChannel } from 'amqplib';
import { Job } from '../domain/payment';
export const QUEUE = 'credit.payments.v1';
export const DLQ = 'credit.payments.invalid.v1';
export async function topology(channel: Channel) {
  await channel.assertQueue(DLQ,{durable:true,arguments:{'x-queue-type':'quorum'}});
  await channel.assertQueue(QUEUE,{durable:true,arguments:{'x-queue-type':'quorum','x-delivery-limit':-1,'x-dead-letter-exchange':'','x-dead-letter-routing-key':DLQ}});
}
export async function connect(url:string) { return amqp.connect(url,{timeout:5000}); }
export async function publish(channel:ConfirmChannel,job:Job,id:string) {
  let returned = false;
  const onReturn = () => { returned = true; };
  channel.on('return',onReturn);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      new Promise<void>((resolve,reject)=>{
        channel.sendToQueue(QUEUE,Buffer.from(JSON.stringify(job)),{persistent:true,mandatory:true,contentType:'application/json',messageId:id},err=>err?reject(err):resolve());
      }),
      new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('Publisher confirm timeout')),2500);})
    ]);
    if(returned) throw new Error('Unroutable job');
  } finally { if(timer) clearTimeout(timer); channel.removeListener('return',onReturn); }
}
