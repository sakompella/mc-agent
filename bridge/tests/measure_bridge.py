"""Compare steady rendering with no pulls versus sequential JPEG pulls."""
import argparse, json, statistics, time, urllib.request
from pathlib import Path

parser=argparse.ArgumentParser()
parser.add_argument("--url",default="http://127.0.0.1:8766")
parser.add_argument("--seconds",type=float,default=10)
parser.add_argument("--output",type=Path,required=True)
args=parser.parse_args()
def request(path, method="GET"):
    with urllib.request.urlopen(urllib.request.Request(args.url+path,method=method,headers={"Content-Type":"application/json"}),timeout=20) as r:
        return r.read(),dict(r.headers)
def stats(): return json.loads(request("/stats")[0])
request("/stats/reset","POST")
time.sleep(args.seconds)
baseline=stats()
request("/stats/reset","POST")
samples=[]
end=time.monotonic()+args.seconds
while time.monotonic()<end:
    start=time.perf_counter()
    data,headers=request("/frame?format=jpeg&width=640&height=360&quality=85")
    samples.append({"latency_ms":(time.perf_counter()-start)*1000,"bytes":len(data),**{k:float(v) for k,v in headers.items() if k.lower().startswith("x-")}})
result={"health":json.loads(request("/health")[0]),"no_pulls":baseline,"with_pulls":stats(),"frame_requests":len(samples),"latency_mean_ms":statistics.mean(x["latency_ms"] for x in samples),"latency_p50_ms":statistics.median(x["latency_ms"] for x in samples),"latency_p95_ms":sorted(x["latency_ms"] for x in samples)[max(0,int(len(samples)*.95)-1)],"samples":samples}
args.output.write_text(json.dumps(result,indent=2))
print(json.dumps({k:v for k,v in result.items() if k!="samples"},indent=2))
