package dev.clef.bridge;

import com.google.gson.Gson;
import com.mojang.blaze3d.platform.NativeImage;
import com.mojang.blaze3d.systems.RenderSystem;
import com.sun.net.httpserver.HttpServer;
import dev.clef.bridge.mixin.KeyMappingAccessor;
import net.fabricmc.api.ClientModInitializer;
import net.fabricmc.loader.api.FabricLoader;
import net.minecraft.client.KeyMapping;
import net.minecraft.client.Minecraft;
import net.minecraft.client.Screenshot;
import net.minecraft.client.gui.screens.DeathScreen;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.awt.image.BufferedImage;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.nio.file.Files;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicBoolean;

public final class ClefBridge implements ClientModInitializer {
 static final Logger LOG = LoggerFactory.getLogger("clef-bridge");
 static final Gson JSON = new Gson();
 static final FrameStats STATS = new FrameStats();
 static final ArrayBlockingQueue<InputRequest> INPUT = new ArrayBlockingQueue<>(128);
 static final HoldExpiry HOLDS = new HoldExpiry(System.currentTimeMillis());
 static final Set<String> TAPS = new HashSet<>();
 static final ExecutorService CONVERT = Executors.newSingleThreadExecutor(r -> daemon(r, "clef-convert"));
 static final AtomicBoolean BUSY = new AtomicBoolean();
 static volatile Frame newest;
 static volatile Map<String,Object> health = Map.of("ok", false);
 static volatile double captureSubmitMs;
 public static volatile double displayMs;
 static final java.util.concurrent.atomic.AtomicLong captureCalls = new java.util.concurrent.atomic.AtomicLong(), captureNanos = new java.util.concurrent.atomic.AtomicLong(), captureMaxNanos = new java.util.concurrent.atomic.AtomicLong();
 static Config config;
 static volatile SourceAllowlist allowlist = SourceAllowlist.parse(null);
 static HttpServer server;
 static ExecutorService http;
 static long lastCapture, frameId;
 static final boolean VULKAN = FabricLoader.getInstance().isModLoaded("vulkanmod");
 static String rendererDescription;
 static String rendererInfo() {
  if (rendererDescription != null) return rendererDescription;
  var gpu = RenderSystem.getDevice();
  String description = gpu.getBackendName() + " / " + gpu.getRenderer() + " / " + gpu.getVendor() + " / " + gpu.getVersion();
  if (FabricLoader.getInstance().isModLoaded("vulkanmod")) {
   try {
    Object device = Class.forName("net.vulkanmod.vulkan.device.DeviceManager").getField("device").get(null);
    description += " / driver " + device.getClass().getField("driverVersion").get(device);
    Object provider = Class.forName("org.lwjgl.vulkan.VK").getMethod("getFunctionProvider").invoke(null);
    if (provider instanceof org.lwjgl.system.SharedLibrary library) description += " / " + library.getName();
   } catch (ReflectiveOperationException e) { LOG.debug("Vulkan driver detail unavailable",e); }
  }
  LOG.info("Renderer: {}", description);
  return rendererDescription = description;
 }
 record Frame(long id, long capturedAt, double readbackMs, BufferedImage image) {}
 static final class Config {
  String bind = "127.0.0.1"; int port = 8766; String token = ""; long capture_interval_ms = 50; java.util.List<String> allow = null; String token_file = "";
 }
 static Thread daemon(Runnable r, String name) { Thread t = new Thread(r,name); t.setDaemon(true); return t; }
 @Override public void onInitializeClient() {
  System.setProperty("java.awt.headless", "true");
  System.setProperty("sun.net.httpserver.maxReqTime", "10");
  System.setProperty("sun.net.httpserver.maxRspTime", "10");
  javax.imageio.ImageIO.setUseCache(false);
  try {
   var path = FabricLoader.getInstance().getConfigDir().resolve("clef-bridge.json");
   if (Files.exists(path)) config = JSON.fromJson(Files.readString(path), Config.class);
   else { config = new Config(); Files.createDirectories(path.getParent()); Files.writeString(path, JSON.toJson(config)); }
   if (config != null && config.token_file != null && !config.token_file.isBlank() && (config.token == null || config.token.isBlank()))
    config.token = Files.readString(java.nio.file.Path.of(config.token_file)).trim();
   if (config == null || config.bind == null || config.port < 1 || config.port > 65535 || config.capture_interval_ms < 10 || config.capture_interval_ms > 60000)
    throw new IllegalArgumentException("Invalid bridge config");
   InetAddress bind = InetAddress.getByName(config.bind);
   if (!bind.isLoopbackAddress() && (config.token == null || config.token.isBlank()))
    throw new IllegalArgumentException("Non-loopback bind requires token");
   allowlist = SourceAllowlist.parse(config.allow);
   server = HttpServer.create(new InetSocketAddress(bind, config.port), 16);
   http = new ThreadPoolExecutor(2, 4, 30, TimeUnit.SECONDS, new ArrayBlockingQueue<>(16), r -> daemon(r,"clef-http"), new ThreadPoolExecutor.AbortPolicy());
   server.setExecutor(http); server.createContext("/", BridgeHttp::handle); server.start();
   LOG.info("Listening on {}:{}", config.bind, config.port);
  } catch (Exception e) { LOG.error("Bridge disabled: {}", e.toString()); }
 }
 public static void frameStart() { if (server != null) STATS.record(System.nanoTime()); }
 public static void capture() {
  if (server == null) return;
  Minecraft mc = Minecraft.getInstance();
  if (!VULKAN) {
   try { GlFrameCapture.poll(); }
   catch (Exception e) { BUSY.set(false); LOG.warn("PBO readback failed", e); }
  }
  try {
   health = Map.of("ok",true,"minecraft_version","1.21.11","renderer", rendererInfo(),
    "window_width",mc.getWindow().getWidth(),"window_height",mc.getWindow().getHeight(),"fps",mc.getFps(),"throttle_reason",mc.getFramerateLimitTracker().getThrottleReason().toString(),
    "fps_limit",mc.getFramerateLimitTracker().getFramerateLimit(),"display_ms",displayMs);
  } catch (Exception e) { /* Renderer startup may not be complete. */ }
  long now = System.nanoTime();
  if (now - lastCapture < config.capture_interval_ms * 1000000L || !BUSY.compareAndSet(false,true)) return;
  lastCapture = now; long capturedAt = System.currentTimeMillis(); long id = ++frameId;
  try {
   if (!VULKAN) GlFrameCapture.submit(id, capturedAt);
   else Screenshot.takeScreenshot(mc.getMainRenderTarget(), image -> {
    double readback = (System.nanoTime() - now) / 1e6;
    try { CONVERT.execute(() -> convert(image, id, capturedAt, readback)); }
    catch (RejectedExecutionException e) { image.close(); BUSY.set(false); }
   });
  } catch (Exception e) { BUSY.set(false); LOG.warn("Capture failed", e); }
  finally { long duration = System.nanoTime()-now; captureSubmitMs = duration/1e6; captureNanos.addAndGet(duration); captureMaxNanos.accumulateAndGet(duration, Math::max); captureCalls.incrementAndGet(); }
 }
 static void convert(NativeImage image, long id, long at, double readback) {
  try (image) {
   BufferedImage copy = new BufferedImage(image.getWidth(),image.getHeight(),BufferedImage.TYPE_INT_RGB);
   copy.setRGB(0,0,image.getWidth(),image.getHeight(),image.getPixels(),0,image.getWidth());
   newest = new Frame(id,at,readback,copy);
  } catch (Exception e) { LOG.warn("Frame conversion failed", e); }
  finally { BUSY.set(false); }
 }
 static KeyMapping key(String name) {
  var o = Minecraft.getInstance().options;
  return switch(name) {
   case "forward" -> o.keyUp; case "back" -> o.keyDown; case "left" -> o.keyLeft; case "right" -> o.keyRight;
   case "jump" -> o.keyJump; case "sneak" -> o.keyShift; case "sprint" -> o.keySprint;
   case "attack" -> o.keyAttack; case "use" -> o.keyUse; case "inventory" -> o.keyInventory; case "drop" -> o.keyDrop;
   default -> o.keyHotbarSlots[Integer.parseInt(name.substring(7))-1];
  };
 }
 static void down(String action, boolean value) {
  if (!action.equals("close_screen") && !action.equals("respawn")) ((KeyMappingAccessor)key(action)).clef$down(value);
 }
 static void press(String action) {
  var mc = Minecraft.getInstance();
  if (action.equals("close_screen")) { if(mc.screen != null) mc.screen.onClose(); return; }
  if (action.equals("respawn")) {
   if (mc.screen instanceof DeathScreen && mc.player != null) { mc.player.respawn(); mc.setScreen(null); }
   return;
  }
  if (mc.screen != null || mc.player == null) return;
  KeyMapping k = key(action); down(action,true);
  var accessor = (KeyMappingAccessor) k; accessor.clef$clicks(accessor.clef$clicks()+1);
 }
 public static void tick() {
  if (server == null) return;
  long now = System.currentTimeMillis();
  for(String a:TAPS) if(!HOLDS.held().contains(a)) down(a,false);
  TAPS.clear();
  InputRequest r;
  while((r=INPUT.poll()) != null) {
   HOLDS.noteInput(now);
   if(r.releaseAll()) { for(String a:HOLDS.held()) down(a,false); HOLDS.releaseAll(); }
   for(String a:r.release()) { HOLDS.release(a); TAPS.remove(a); down(a,false); }
   for(String a:r.hold()) { if(HOLDS.hold(a, now, r.holdMs())) press(a); }
   for(String a:r.tap()) { press(a); TAPS.add(a); }
   var player = Minecraft.getInstance().player;
   if(player != null) player.turn(r.yawDeg()/0.15, r.pitchDeg()/0.15);
  }
  for(String a:HOLDS.expire(now)) down(a,false);
  for(String a:HOLDS.held()) down(a, Minecraft.getInstance().screen == null);
 }
 public static void close() {
  HiddenFrameLimiter.close();
  HiddenMode.endRenderActivity();
  if (!VULKAN) GlFrameCapture.close();
  if(server != null) { server.stop(0); server=null; }
  if(http != null) http.shutdownNow(); CONVERT.shutdownNow();
 }
}
