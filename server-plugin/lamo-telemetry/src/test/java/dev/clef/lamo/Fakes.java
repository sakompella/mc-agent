package dev.clef.lamo;

import java.lang.reflect.Proxy;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.Function;
import org.bukkit.Bukkit;
import org.bukkit.Location;
import org.bukkit.Material;
import org.bukkit.World;
import org.bukkit.block.Block;
import org.bukkit.entity.Player;

/** Bukkit interfaces answered from a map, so the handlers and commands run without a server. */
final class Fakes {
    static final int TICK = 4242;
    static final List<Player> ONLINE = new CopyOnWriteArrayList<>();

    /** Bukkit.setServer wants Paper's build info, which only a real server has. */
    static {
        try {
            var field = Bukkit.class.getDeclaredField("server");
            field.setAccessible(true);
            field.set(null, fake(org.bukkit.Server.class, Map.of("getOnlinePlayers", ONLINE, "getCurrentTick", TICK)));
        } catch (ReflectiveOperationException e) {
            throw new ExceptionInInitializerError(e);
        }
    }

    private Fakes() {}

    /** An answer that is a {@link Function} gets the call's arguments. Unlisted methods return null, 0 or false. */
    @SuppressWarnings("unchecked")
    static <T> T fake(Class<T> type, Map<String, Object> answers) {
        return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[] {type}, (proxy, method, args) -> {
            if (method.getDeclaringClass() == Object.class) {
                return switch (method.getName()) {
                    case "hashCode" -> System.identityHashCode(proxy);
                    case "equals" -> proxy == args[0];
                    default -> type.getSimpleName();
                };
            }
            Object answer = answers.get(method.getName());
            if (answer instanceof Function<?, ?> compute) {
                return ((Function<Object[], Object>) compute).apply(args);
            }
            if (answer != null) {
                return answer;
            }
            Class<?> returns = method.getReturnType();
            if (!returns.isPrimitive() || returns == void.class) {
                return null;
            }
            return returns == boolean.class ? (Object) false : returns == long.class ? (Object) 0L : returns == float.class ? (Object) 0f : returns == double.class ? (Object) 0.0 : returns == int.class ? (Object) 0 : returns == short.class ? (Object) (short) 0 : returns == byte.class ? (Object) (byte) 0 : (Object) (char) 0;
        }));
    }

    /** Blocks whose type depends on the column and height asked for. */
    static World world(String name, Function<int[], Material> typeAt) {
        Function<Object[], Object> byCoords = args -> block(args[0] instanceof Location at ? new int[] {at.getBlockX(), at.getBlockY(), at.getBlockZ()} : new int[] {(int) args[0], (int) args[1], (int) args[2]}, typeAt);
        return fake(World.class, Map.of("getName", name, "getBlockAt", byCoords));
    }

    static Block block(int[] at, Function<int[], Material> typeAt) {
        return fake(Block.class, Map.of("getType", typeAt.apply(at), "getX", at[0], "getY", at[1], "getZ", at[2]));
    }
}
