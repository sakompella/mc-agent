"""Bounded HTTP measurements. Does not launch a client or access the desktop."""
import argparse, json, time, urllib.request
from pathlib import Path
p=argparse.ArgumentParser()
p.add_argument("output"); p.add_argument("--seconds",type=float,default=8)
p.add_argument("--warmup",type=float,default=0)
p.add_argument("--interval",type=float,default=0.1)
p.add_argument("--port",type=int,default=8766)
a=p.parse_args()
base=f"http://127.0.0.1:{a.port}"
def get(path):
 with urllib.request.urlopen(base+path,timeout=3) as r: return r.read(), dict(r.headers)
time.sleep(a.warmup)
health=json.loads(get("/health")[0])
req=urllib.request.Request(base+"/stats/reset",data=b"{}",headers={"Content-Type":"application/json"})
with urllib.request.urlopen(req,timeout=3) as r: r.read()
samples=[]; start=time.monotonic()
while time.monotonic()-start<a.seconds:
 body,headers=get("/frame?format=jpeg&width=320&height=180&quality=70")
 samples.append({"at":time.monotonic()-start,**{k:v for k,v in headers.items() if k.lower().startswith("x-")}})
 time.sleep(a.interval)
result={"health_start":health,"health_end":json.loads(get("/health")[0]),"stats":json.loads(get("/stats")[0]),"samples":samples}
Path(a.output).write_text(json.dumps(result,indent=2))
print(json.dumps({k:v for k,v in result.items() if k!="samples"}))
