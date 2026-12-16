import {createInterface} from 'node:readline'
const log=[]
const which=process.argv[2]
for await(const s of createInterface({input:process.stdin})){
 const {id,method}=JSON.parse(s)
 if(method!=='history')log.push(method)
 let result=null, error
 if(method==='prepareExit'){
    if(which==='mute')continue
    if(which==='slow'){setTimeout(()=>{log.push('late');console.log(JSON.stringify({id,result:true}))},350);continue}
    if(which==='offline')error='service_unavailable'
    else if(which==='broken')result='unknown'
    else result=which!=='idle'
 } else if(method==='history')result=log
 else if(method==='drain'){
   if(which==='full')error='save_failed'
   if(which==='drainlost')error='service_unavailable'
   if(which==='lie')result=false
 } else if(method==='cancelExit'&&which==='badcancel')result=false
 console.log(JSON.stringify(error?{id,error}:{id,result}))
}
