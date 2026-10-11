package dev.lamo

import dev.lamo.mixin.GameRendererAccessor
import net.minecraft.client.Minecraft
import net.minecraft.core.Direction
import net.minecraft.world.level.ClipContext
import net.minecraft.world.level.material.FogType
import net.minecraft.world.phys.HitResult
import net.minecraft.world.phys.Vec3
import org.joml.Vector3fc

/**
 * Casts the height grid's rays through the client's own camera and the game's own clip. Client thread only. Rays stop at the first
 * block outline or fluid surface they meet, as the crosshair would: what is drawn stops them, so nothing hidden reaches the grid.
 */
internal object HeightGridReader {
    private const val REACH = 12.0
    private const val LOG_EVERY = 200

    private var timed = 0
    private var totalNanos = 0L
    private var maxNanos = 0L

    /** Null while the game world is not on screen. Logs the mean and the worst time of a computation every [LOG_EVERY] of them. */
    fun read(mc: Minecraft): HeightGridReport? {
        val started = System.nanoTime()
        val report = compute(mc) ?: return null
        val took = System.nanoTime() - started
        timed += 1
        totalNanos += took
        maxNanos = maxOf(maxNanos, took)
        if (timed == LOG_EVERY) {
            Lamo.LOG.info("Height grid: {} computations, mean {} ms, max {} ms", timed, "%.2f".format(totalNanos / 1e6 / timed), "%.2f".format(maxNanos / 1e6))
            timed = 0
            totalNanos = 0
            maxNanos = 0
        }
        return report
    }

    private fun compute(mc: Minecraft): HeightGridReport? {
        if (mc.screen != null || mc.overlay != null) return null
        val player = mc.player ?: return null
        val level = mc.level ?: return null
        val camera = mc.gameRenderer.mainCamera
        val window = mc.window
        if (!camera.isInitialized || window.width <= 0 || window.height <= 0) return null
        val fov = (mc.gameRenderer as GameRendererAccessor).lamoFov(camera, camera.partialTickTime, true)
        val from = camera.position()
        val eye = Vector3(from.x, from.y, from.z)
        // From inside water or lava the player sees through it, so only a fluid seen from outside stops a ray.
        val fluid = if (camera.fluidInCamera == FogType.NONE) ClipContext.Fluid.ANY else ClipContext.Fluid.NONE
        val directions = ScreenRays.directions(vector(camera.forwardVector()), vector(camera.upVector()), vector(camera.leftVector()), fov.toDouble(), window.width.toDouble() / window.height)
        val rays = directions.map { direction ->
            val to = Vec3(from.x + direction.x * REACH, from.y + direction.y * REACH, from.z + direction.z * REACH)
            val hit = level.clip(ClipContext(from, to, ClipContext.Block.OUTLINE, fluid, player))
            if (hit.type == HitResult.Type.MISS) RaySample(eye, direction, REACH, null)
            else RaySample(eye, direction, hit.location.distanceTo(from), faceOf(hit.direction))
        }
        val feet = player.blockPosition()
        return HeightGrid.report(HeightColumns.accumulate(rays, feet.y), BlockColumn(feet.x, feet.z), camera.yRot().toDouble())
    }

    private fun vector(v: Vector3fc) = Vector3(v.x().toDouble(), v.y().toDouble(), v.z().toDouble())

    private fun faceOf(direction: Direction) = when (direction) {
        Direction.UP -> Face.UP
        Direction.DOWN -> Face.DOWN
        Direction.NORTH -> Face.NORTH
        Direction.SOUTH -> Face.SOUTH
        Direction.WEST -> Face.WEST
        Direction.EAST -> Face.EAST
    }
}
