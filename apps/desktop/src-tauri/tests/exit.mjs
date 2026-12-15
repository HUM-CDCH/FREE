import {createInterface} from 'node:readline'
const log=[]
for await(const s of createInterface({input:process.stdin})){
 const {id,method}=JSON.parse(s)
 if(method!=='history')log.push(method)
 const result=method==='prepareExit'?process.argv[2]!=='idle':method==='history'?log:null
 console.log(JSON.stringify(method==='drain'&&process.argv[2]==='full'?{id,error:'save_failed'}:{id,result}))
}
