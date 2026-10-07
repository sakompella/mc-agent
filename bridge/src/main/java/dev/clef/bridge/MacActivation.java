package dev.clef.bridge;

import java.util.Locale;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * macOS only: makes the process an "accessory" app (no Dock icon, no menu bar, never frontmost)
 * so a hidden bridge window does not steal activation. Does nothing on other systems.
 *
 * <p>Call on the main thread after glfwInit and before glfwCreateWindow. Failures are logged and
 * ignored. The LWJGL ObjC classes live in {@link Native} so Linux and Windows never load them.
 */
public final class MacActivation {
    private static final Logger LOG = LoggerFactory.getLogger("clef-bridge");
    /** NSApplicationActivationPolicyAccessory. */
    private static final long POLICY_ACCESSORY = 1L;
    private static boolean done;

    private MacActivation() {}

    public static synchronized void suppressActivation() {
        if (done || !System.getProperty("os.name", "").toLowerCase(Locale.ROOT).contains("mac")) {
            return;
        }
        done = true;
        try {
            if (!Native.setAccessoryPolicy()) {
                LOG.warn("NSApp rejected setActivationPolicy:Accessory");
            }
        } catch (Throwable t) {
            LOG.warn("Could not suppress macOS activation: {}", t.toString());
        }
    }

    private static final class Native {
        static boolean setAccessoryPolicy() {
            long msgSend = org.lwjgl.system.macosx.ObjCRuntime.getLibrary().getFunctionAddress("objc_msgSend");
            long nsApplication = org.lwjgl.system.macosx.ObjCRuntime.objc_getClass("NSApplication");
            long sharedApplication = org.lwjgl.system.macosx.ObjCRuntime.sel_getUid("sharedApplication");
            long setPolicy = org.lwjgl.system.macosx.ObjCRuntime.sel_getUid("setActivationPolicy:");
            if (msgSend == 0 || nsApplication == 0 || sharedApplication == 0 || setPolicy == 0) {
                throw new IllegalStateException("ObjC runtime symbol missing");
            }
            long app = org.lwjgl.system.JNI.invokePPP(nsApplication, sharedApplication, msgSend);
            if (app == 0) {
                throw new IllegalStateException("NSApplication.sharedApplication returned nil");
            }
            // BOOL return is one byte; mask because the int return may carry garbage upper bits.
            return (org.lwjgl.system.JNI.invokePPJI(app, setPolicy, POLICY_ACCESSORY, msgSend) & 0xFF) != 0;
        }
    }
}
