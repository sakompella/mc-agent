package dev.clef.bridge;

import com.sun.net.httpserver.HttpExchange;
import javax.imageio.ImageIO;
import javax.imageio.ImageWriteParam;
import javax.imageio.IIOImage;
import java.awt.RenderingHints;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Semaphore;

final class BridgeHttp {
 private static final Semaphore ENCODERS = new Semaphore(2);
 static void handle(HttpExchange x) throws IOException {
  try {
   if (!ClefBridge.allowlist.allows(x.getRemoteAddress().getAddress())) { json(x,403,Map.of("error","Source address not allowed")); return; }
   if (x.getRequestHeaders().containsKey("Origin")) { json(x,403,Map.of("error","Browser origins are not allowed")); return; }
   if (x.getRequestMethod().equals("POST") && !"application/json".equalsIgnoreCase(x.getRequestHeaders().getFirst("Content-Type"))) { json(x,415,Map.of("error","Content-Type must be application/json")); return; }
   String token = ClefBridge.config.token;
   if(token != null && !token.isEmpty()) {
    String auth = x.getRequestHeaders().getFirst("Authorization");
    if(auth == null || !MessageDigest.isEqual(auth.getBytes(StandardCharsets.UTF_8),("Bearer "+token).getBytes(StandardCharsets.UTF_8))) {
     json(x,401,Map.of("error","Unauthorized")); return;
    }
   }
   if ((token == null || token.isEmpty()) && x.getLocalAddress().getAddress().isLoopbackAddress()) {
    String host = x.getRequestHeaders().getFirst("Host");
    Set<String> allowed = Set.of("localhost:"+ClefBridge.config.port,"127.0.0.1:"+ClefBridge.config.port,"[::1]:"+ClefBridge.config.port);
    if(host == null || !allowed.contains(host.toLowerCase(java.util.Locale.ROOT))) { json(x,403,Map.of("error","Invalid loopback Host")); return; }
   }
   String path = x.getRequestURI().getPath(), method=x.getRequestMethod();
   switch(path) {
    case "/health" -> { require(method,"GET"); json(x,200,ClefBridge.health); }
    case "/stats" -> { require(method,"GET"); var stats=new HashMap<>(ClefBridge.STATS.snapshot()); stats.putAll(LimiterStats.snapshot()); stats.put("capture_submit_ms",ClefBridge.captureSubmitMs); long n=ClefBridge.captureCalls.get(); stats.put("capture_calls",n); stats.put("capture_submit_mean_ms",n==0?0:ClefBridge.captureNanos.get()/1e6/n); stats.put("capture_submit_max_ms",ClefBridge.captureMaxNanos.get()/1e6); json(x,200,stats); }
    case "/stats/reset" -> { require(method,"POST"); ClefBridge.STATS.reset(); LimiterStats.reset(); ClefBridge.captureCalls.set(0); ClefBridge.captureNanos.set(0); ClefBridge.captureMaxNanos.set(0); json(x,200,Map.of("ok",true)); }
    case "/input" -> {
     require(method,"POST"); byte[] body=x.getRequestBody().readNBytes(8193);
     if(body.length>8192) throw new IllegalArgumentException("Body exceeds 8192 bytes");
     var input=InputRequest.parse(new String(body,StandardCharsets.UTF_8));
     if(ClefBridge.INPUT.offer(input)) json(x,202,Map.of("ok",true));
     else json(x,429,Map.of("error","Input queue full"));
    }
    case "/frame" -> { require(method,"GET"); frame(x); }
    default -> json(x,404,Map.of("error","Not found"));
   }
  } catch(IllegalArgumentException e) { json(x,400,Map.of("error", e.getMessage()==null?"Invalid request":e.getMessage())); }
  catch(Exception e) { ClefBridge.LOG.warn("HTTP request failed",e); json(x,500,Map.of("error","Bridge error")); }
  finally { x.close(); }
 }
 private static void require(String actual,String expected) { if(!actual.equals(expected)) throw new IllegalArgumentException("Expected "+expected); }
 private static void json(HttpExchange x,int code,Object value) throws IOException {
  byte[] body=ClefBridge.JSON.toJson(value).getBytes(StandardCharsets.UTF_8);
  x.getResponseHeaders().set("Content-Type","application/json"); x.getResponseHeaders().set("Cache-Control","no-store");
  x.sendResponseHeaders(code,body.length); x.getResponseBody().write(body);
 }
 private static Map<String,String> query(String text) {
  Map<String,String> out=new HashMap<>();
  if(text != null) for(String part:text.split("&")) {
   String[] pair=part.split("=",2);
   String name=URLDecoder.decode(pair[0],StandardCharsets.UTF_8);
   if(pair.length!=2 || out.put(name,URLDecoder.decode(pair[1],StandardCharsets.UTF_8))!=null) throw new IllegalArgumentException("Invalid query");
  }
  if(!Set.of("format","width","height","quality").containsAll(out.keySet())) throw new IllegalArgumentException("Unknown frame option");
  return out;
 }
 private static int integer(Map<String,String> q,String name,int fallback,int min,int max) {
  int n=Integer.parseInt(q.getOrDefault(name,Integer.toString(fallback)));
  if(n<min || n>max) throw new IllegalArgumentException(name+" out of range"); return n;
 }
 private static void frame(HttpExchange x) throws IOException {
  Map<String,String> q=query(x.getRequestURI().getRawQuery());
  String format=q.getOrDefault("format","jpeg");
  if(!format.equals("jpeg") && !format.equals("png")) throw new IllegalArgumentException("format must be jpeg or png");
  int width=integer(q,"width",640,1,1920),height=integer(q,"height",360,1,1080),quality=integer(q,"quality",85,1,100);
  if(!ENCODERS.tryAcquire()) { json(x,429,Map.of("error","Encoder busy")); return; }
  try {
   // Sample the latest snapshot only after admission. There is no frame queue.
   var f=ClefBridge.newest;
   if(f==null) { json(x,503,Map.of("error","No frame yet")); return; }
   long start=System.nanoTime();
   BufferedImage scaled=new BufferedImage(width,height,BufferedImage.TYPE_INT_RGB);
   var graphics=scaled.createGraphics();
   try { graphics.setRenderingHint(RenderingHints.KEY_INTERPOLATION,RenderingHints.VALUE_INTERPOLATION_BILINEAR); graphics.drawImage(f.image(),0,0,width,height,null); }
   finally { graphics.dispose(); }
   ByteArrayOutputStream bytes=new ByteArrayOutputStream();
   var writer=ImageIO.getImageWritersByFormatName(format).next();
   try(var stream=ImageIO.createImageOutputStream(bytes)) {
    writer.setOutput(stream); var params=writer.getDefaultWriteParam();
    if(format.equals("jpeg")) { params.setCompressionMode(ImageWriteParam.MODE_EXPLICIT); params.setCompressionQuality(quality/100f); }
    writer.write(null,new IIOImage(scaled,null,null),params);
   } finally { writer.dispose(); }
   var headers=x.getResponseHeaders();
   headers.set("Content-Type","image/"+format); headers.set("Cache-Control","no-store");
   headers.set("X-Frame-Width",Integer.toString(width)); headers.set("X-Frame-Height",Integer.toString(height));
   headers.set("X-Source-Width",Integer.toString(f.image().getWidth())); headers.set("X-Source-Height",Integer.toString(f.image().getHeight()));
   headers.set("X-Frame-Id",Long.toString(f.id())); headers.set("X-Captured-At-Ms",Long.toString(f.capturedAt()));
   headers.set("X-Age-Ms",Long.toString(Math.max(0,System.currentTimeMillis()-f.capturedAt())));
   headers.set("X-Readback-Timing",ClefBridge.VULKAN ? "submit-to-callback" : "render-thread-cpu");
   headers.set("X-Readback-Ms",Double.toString(f.readbackMs())); headers.set("X-Encode-Ms",Double.toString((System.nanoTime()-start)/1e6));
   byte[] body=bytes.toByteArray(); x.sendResponseHeaders(200,body.length); x.getResponseBody().write(body);
  } finally { ENCODERS.release(); }
 }
}
