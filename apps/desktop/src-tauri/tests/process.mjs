import {createInterface} from 'node:readline'
import {writeFileSync} from 'node:fs'
for await (const line of createInterface({input:process.stdin})) {
 const {id,method,params}=JSON.parse(line)
 if(typeof id!=='number'||id<=0||!Number.isInteger(id)) throw Error('id')
 const send=message=>process.stdout.write(JSON.stringify({id,...message})+'\n')
 switch(method) {
 case 'error':send({error:'model_not_found'});break
 case 'error_code':send({error:params});break
 case 'leak':send({error:'echo key=NOT-A-REAL-SECRET url?'});break
 case 'slow':setTimeout(()=>send({result:params}),280);break
 case 'hang':break
 case 'bad':process.stdout.write('NOT-A-REAL-SECRET\n');break
 case 'wrong':send({id:id+1000,result:'NOT-A-REAL-SECRET'});break
 case 'exit':process.exit(0);break
 case 'two':send({result:'bad',error:'conflict'});break
 case 'heartbeat':writeFileSync(params,'online');send({result:true}); break
 default:send({result:params})
 }
}
if(process.argv[2]) writeFileSync(process.argv[2],'closed')
