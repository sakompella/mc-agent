package dev.lamo

import java.lang.reflect.Array as ReflectArray
import java.lang.reflect.Proxy
import java.util.concurrent.CopyOnWriteArrayList
import org.bukkit.Bukkit
import org.bukkit.Location
import org.bukkit.Material
import org.bukkit.Server
import org.bukkit.UnsafeValues
import org.bukkit.World
import org.bukkit.block.Block
import org.bukkit.entity.Player

/** An answer that is a [Compute] gets the call's arguments. */
internal fun interface Compute {
    fun call(args: List<Any?>): Any?
}

/** Bukkit interfaces answered from a map, so the handlers and commands run without a server. */
internal object Fakes {
    const val TICK = 4242
    val online = CopyOnWriteArrayList<Player>()

    /** Bukkit.setServer wants Paper's build info, which only a real server has. A WorldCreator asks the server's unsafe values for the main world's name. */
    init {
        Bukkit::class.java.getDeclaredField("server").apply {
            isAccessible = true
            @Suppress("DEPRECATION") // WorldCreator reads the main world's name through Bukkit.getUnsafe, so the fake server must answer it
            val unsafe = fake<UnsafeValues>(mapOf("getMainLevelName" to "world"))
            set(null, fake<Server>(mapOf("getOnlinePlayers" to online, "getCurrentTick" to TICK, "getUnsafe" to unsafe)))
        }
    }

    /** Unlisted methods return null, 0 or false. */
    fun <T : Any> fake(type: Class<T>, answers: Map<String, Any?> = emptyMap()): T =
        type.cast(
            Proxy.newProxyInstance(type.classLoader, arrayOf(type)) { proxy, method, args ->
                if (method.declaringClass == Any::class.java) {
                    return@newProxyInstance when (method.name) {
                        "hashCode" -> System.identityHashCode(proxy)
                        "equals" -> proxy === args[0]
                        else -> type.simpleName
                    }
                }
                val answer = answers[method.name]
                val returns = method.returnType
                when {
                    answer is Compute -> answer.call(args?.toList().orEmpty())
                    answer != null -> answer
                    returns.isPrimitive && returns != Void.TYPE -> ReflectArray.get(ReflectArray.newInstance(returns, 1), 0)
                    else -> null
                }
            }
        )

    inline fun <reified T : Any> fake(answers: Map<String, Any?> = emptyMap()): T = fake(T::class.java, answers)

    /** Blocks whose type depends on the column and height asked for. */
    fun world(name: String, typeAt: (IntArray) -> Material): World =
        fake(
            mapOf(
                "getName" to name,
                "getBlockAt" to
                    Compute { args ->
                        val at = args[0]
                        block(
                            if (at is Location) intArrayOf(at.blockX, at.blockY, at.blockZ) else intArrayOf(at as Int, args[1] as Int, args[2] as Int),
                            typeAt,
                        )
                    },
            )
        )

    fun block(at: IntArray, typeAt: (IntArray) -> Material): Block = fake(mapOf("getType" to typeAt(at), "getX" to at[0], "getY" to at[1], "getZ" to at[2]))

    /** Java annotations make some parameters non-null in Kotlin, though the events accept null. */
    @Suppress("UNCHECKED_CAST") fun <T> absent(): T = null as T // T is erased, so the cast never runs; null reaches Java as the null it accepts
}
