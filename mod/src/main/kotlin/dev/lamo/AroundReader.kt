package dev.lamo

import java.util.IdentityHashMap
import java.util.PriorityQueue
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import net.minecraft.client.Minecraft
import net.minecraft.core.BlockPos
import net.minecraft.world.effect.MobEffects
import net.minecraft.world.entity.Entity
import net.minecraft.world.entity.item.ItemEntity
import net.minecraft.world.entity.player.Player
import net.minecraft.world.level.Level
import net.minecraft.world.level.block.Block
import net.minecraft.world.level.chunk.status.ChunkStatus
import net.minecraft.world.phys.AABB
import net.minecraft.world.phys.shapes.CollisionContext

/**
 * The around read (relaxed sight, `agent.sight: "around"`): the blocks and entities of the client's own world in every direction, not only those in the frame,
 * that a ray from the eye reaches within [Around.RADIUS] blocks, through the same drawn block shapes as the crosshair's ray ([LevelVoxels]) and lit as the
 * visible surfaces read judges ([VisibleSurfaces.lit]). Render thread only. Taken for the frame the game just drew ([HeightGridReader.drawnFrame]), for its eye
 * and camera.
 *
 * The scan of the blocks is the costly part: it reads every block within the radius once and keeps, for each block id, the [Around.CANDIDATES_PER_ID] nearest
 * with an open face, then tries lines of sight to those only. It is kept for [SCAN_NS] or until the eye has moved a block, and every frame in between turns the
 * kept places toward the camera again. The entities are cast every frame.
 */
internal object AroundReader {
    private val timer = ReadTimer("Around")

    /** How long a scan of the blocks is kept, and how far the eye may move before it is not. */
    private const val SCAN_NS = 500_000_000L
    private const val MOVED = 1.0

    /** A block seen from the eye: its game id, its place and the point of it the ray reached. */
    private class Seen(val name: String, val pos: BlockPos, val point: Vector3)

    private class Scan(val level: Level, val at: Long, val eye: Vector3, val seen: List<Seen>)

    private var scan: Scan? = null

    fun read(mc: Minecraft): AroundReport? = timer.time {
        val frame = HeightGridReader.drawnFrame(mc) ?: return@time null
        val eye = frame.view.eye
        val forward = frame.view.direction(0.0, 0.0)
        val spawn = frame.level.respawnData.pos()
        val origin = Vector3(spawn.x + 0.5, 0.0, spawn.z + 0.5)
        val darken = frame.level.skyDarken
        val nightVision = frame.player.hasEffect(MobEffects.NIGHT_VISION)
        val blocks =
            blocksSeen(frame, eye, darken, nightVision).map { seen ->
                AroundBlock(
                    seen.name,
                    Around.spot(eye, forward, seen.point, Vector3((seen.pos.x - spawn.x).toDouble(), seen.pos.y.toDouble(), (seen.pos.z - spawn.z).toDouble())),
                )
            }
        AroundReport(blocks, entitiesSeen(mc, frame, eye, forward, origin, darken, nightVision))
    }

    private fun blocksSeen(frame: HeightGridReader.DrawnFrame, eye: Vector3, darken: Int, nightVision: Boolean): List<Seen> {
        val now = System.nanoTime()
        val kept = scan
        if (kept != null && kept.level === frame.level && now - kept.at <= SCAN_NS && (eye - kept.eye).length() <= MOVED) return kept.seen
        val seen = scanBlocks(frame, eye, darken, nightVision)
        scan = Scan(frame.level, now, eye, seen)
        return seen
    }

    private fun scanBlocks(frame: HeightGridReader.DrawnFrame, eye: Vector3, darken: Int, nightVision: Boolean): List<Seen> {
        val level = frame.level
        val candidates = nearestOpenBlocks(level, eye)
        val world = LevelVoxels(level, CollisionContext.of(frame.player), onlyDrawn = true)
        val found = HashMap<String, List<Pair<BlockCandidate, Vector3>>>()
        for ((name, nearest) in candidates) {
            found[name] = Around.places(nearest) { candidate -> sight(level, world, eye, candidate, darken, nightVision) }
        }
        return Around.nearestIds(found) { (candidate, _) -> candidate.distanceSquared }
            .map { (candidate, point) -> Seen(candidate.name, BlockPos(candidate.x, candidate.y, candidate.z), point) }
    }

    /**
     * For each block id within the radius, its nearest [Around.CANDIDATES_PER_ID] blocks that are drawn and have a face open to a block that does not occlude.
     */
    private fun nearestOpenBlocks(level: Level, eye: Vector3): Map<String, List<BlockCandidate>> {
        val radius = Around.RADIUS
        val limit = radius * radius
        val names = IdentityHashMap<Block, String>()
        val heaps = HashMap<String, PriorityQueue<BlockCandidate>>()
        val low = max(level.minY, floor(eye.y - Around.VERTICAL).toInt())
        val high = min(level.maxY, ceil(eye.y + Around.VERTICAL).toInt())
        val pos = BlockPos.MutableBlockPos()
        for (chunkX in floor((eye.x - radius) / 16).toInt()..floor((eye.x + radius) / 16).toInt()) {
            for (chunkZ in floor((eye.z - radius) / 16).toInt()..floor((eye.z + radius) / 16).toInt()) {
                val chunk = level.getChunk(chunkX, chunkZ, ChunkStatus.FULL, false) ?: continue
                for (index in chunk.sections.indices) {
                    val section = chunk.sections[index]
                    if (section.hasOnlyAir()) continue
                    val baseY = level.getSectionYFromSectionIndex(index) * 16
                    if (baseY + 15 < low || baseY > high) continue
                    if (
                        gap(eye.x, chunkX * 16.0, chunkX * 16.0 + 16) +
                            gap(eye.y, baseY.toDouble(), baseY + 16.0) +
                            gap(eye.z, chunkZ * 16.0, chunkZ * 16.0 + 16) > limit
                    )
                        continue
                    for (ly in 0..15) {
                        val y = baseY + ly
                        if (y < low || y > high) continue
                        val dy = y + 0.5 - eye.y
                        for (lz in 0..15) {
                            val z = chunkZ * 16 + lz
                            val dz = z + 0.5 - eye.z
                            for (lx in 0..15) {
                                val state = section.getBlockState(lx, ly, lz)
                                if (state.isAir) continue
                                val x = chunkX * 16 + lx
                                val dx = x + 0.5 - eye.x
                                val distance = dx * dx + dy * dy + dz * dz
                                if (distance > limit) continue
                                val name = names.getOrPut(state.block) { GameIds.of(state.block).takeIf(Sight::isName) ?: "" }
                                if (name.isEmpty()) continue
                                val heap = heaps.getOrPut(name) { PriorityQueue(Around.CANDIDATES_PER_ID + 1, compareByDescending { it.distanceSquared }) }
                                if (heap.size >= Around.CANDIDATES_PER_ID && distance >= heap.peek().distanceSquared) continue
                                if (!isDrawn(state) || !open(level, pos.set(x, y, z))) continue
                                heap.add(BlockCandidate(name, x, y, z, distance))
                                if (heap.size > Around.CANDIDATES_PER_ID) heap.poll()
                            }
                        }
                    }
                }
            }
        }
        return heaps.mapValues { it.value.toList() }
    }

    /** The squared distance along one axis from [at] to the span [low] to [high]. */
    private fun gap(at: Double, low: Double, high: Double): Double {
        val d = if (at < low) low - at else if (at > high) at - high else 0.0
        return d * d
    }

    /** Whether a block next to [pos] lets sight in: it does not occlude. */
    private fun open(level: Level, pos: BlockPos.MutableBlockPos): Boolean {
        val x = pos.x
        val y = pos.y
        val z = pos.z
        for (face in Face.entries) {
            if (!level.getBlockState(pos.set(x + face.dx, y + face.dy, z + face.dz)).canOcclude()) return true
        }
        return false
    }

    /**
     * The point of [candidate] a ray from [eye] reaches, aiming at its middle and then at the middle of each face that looks toward the eye; null when none
     * does, or the face is too dark.
     */
    private fun sight(level: Level, world: LevelVoxels, eye: Vector3, candidate: BlockCandidate, darken: Int, nightVision: Boolean): Vector3? {
        val middle = Vector3(candidate.x + 0.5, candidate.y + 0.5, candidate.z + 0.5)
        val faces = Face.entries.filter { (eye.x - middle.x) * it.dx + (eye.y - middle.y) * it.dy + (eye.z - middle.z) * it.dz > 0.5 }
        val aims = listOf(middle) + faces.map { middle + Vector3(it.dx * 0.5, it.dy * 0.5, it.dz * 0.5) }
        for (aim in aims) {
            val to = aim - eye
            val distance = to.length()
            if (distance < 1e-3) continue
            val sample = RayCaster.cast(world, emptyList(), eye, to * (1 / distance), distance + 1.0)
            val stop = sample.stop ?: continue
            val litAt =
                when (stop) {
                    is Stop.Block ->
                        if (stop.x == candidate.x && stop.y == candidate.y && stop.z == candidate.z)
                            (sample.end as? RayEnd.Block)?.let { BlockPos(it.x + it.face.dx, it.y + it.face.dy, it.z + it.face.dz) }
                        else null
                    is Stop.Fluid -> if (stop.x == candidate.x && stop.y == candidate.y && stop.z == candidate.z) BlockPos(stop.x, stop.y, stop.z) else null
                    is Stop.Entity -> null
                } ?: continue
            val state = level.getBlockState(BlockPos(candidate.x, candidate.y, candidate.z))
            val emits = state.lightEmission > 0 || (stop is Stop.Fluid && stop.kind == FluidKind.LAVA)
            if (!VisibleSurfaces.lit(level.getRawBrightness(litAt, darken), emits, nightVision)) continue
            return eye + sample.direction * sample.length
        }
        return null
    }

    /**
     * The entities within the radius with a line of sight to the middle or the head of their box, at most [Around.PER_KIND] of each kind and [Around.MAX_KINDS]
     * kinds.
     */
    private fun entitiesSeen(
        mc: Minecraft,
        frame: HeightGridReader.DrawnFrame,
        eye: Vector3,
        forward: Vector3,
        origin: Vector3,
        darken: Int,
        nightVision: Boolean,
    ): List<AroundEntity> {
        val radius = Around.RADIUS
        val near = AABB(eye.x - radius, eye.y - radius, eye.z - radius, eye.x + radius, eye.y + radius, eye.z + radius)
        val blockers =
            LevelVoxels(frame.level, CollisionContext.of(frame.player), onlyDrawn = true).let { world ->
                VoxelWorld { x, y, z -> world.at(x, y, z).sightBlocker }
            }
        val candidates =
            frame.level
                .getEntities(null, near) { it !== frame.player && it !== frame.camera && !it.isRemoved && !it.isInvisibleTo(frame.player) }
                .map { it to (centre(it, frame.partialTick) - eye).length() }
                .filter { it.second <= radius }
                .sortedBy { it.second }
                .take(MAX_TRIED)
        val perKind = HashMap<String, MutableList<AroundEntity>>()
        for ((entity, distance) in candidates) {
            val kind = GameIds.of(entity.type).takeIf(Sight::isName) ?: continue
            val named = perKind.getOrPut(kind) { ArrayList() }
            if (named.size == Around.PER_KIND) continue
            if (!VisibleSurfaces.lit(frame.level.getRawBrightness(entity.blockPosition(), darken), emits = false, nightVision = nightVision)) continue
            val box = entity.boundingBox.move(entity.getPosition(frame.partialTick).subtract(entity.position()))
            val points =
                listOf(
                    Vector3((box.minX + box.maxX) / 2, (box.minY + box.maxY) / 2, (box.minZ + box.maxZ) / 2),
                    Vector3((box.minX + box.maxX) / 2, box.maxY - 0.1 * (box.maxY - box.minY), (box.minZ + box.maxZ) / 2),
                )
            val point = points.firstOrNull { clear(blockers, eye, it) } ?: continue
            val feet = entity.getPosition(frame.partialTick)
            val at = Vector3(Around.tenth(feet.x - origin.x), Around.tenth(feet.y), Around.tenth(feet.z - origin.z))
            val item = (entity as? ItemEntity)?.item?.item?.let { GameIds.of(it) }?.takeIf(Sight::isName)
            val name = (entity as? Player)?.gameProfile?.name()?.takeIf(Sight::isPlayerName)
            named.add(AroundEntity(kind, Around.spot(eye, forward, point, at), name, item))
        }
        return perKind.values
            .sortedBy { kinds -> kinds.minOfOrNull { it.spot.blocks } ?: Double.MAX_VALUE }
            .filter { it.isNotEmpty() }
            .take(Around.MAX_KINDS)
            .flatten()
            .sortedBy { it.spot.blocks }
    }

    /** How many of the nearest entities get a line of sight tried. */
    private const val MAX_TRIED = 160

    private fun centre(entity: Entity, partialTick: Float): Vector3 {
        val box = entity.boundingBox.move(entity.getPosition(partialTick).subtract(entity.position()))
        return Vector3((box.minX + box.maxX) / 2, (box.minY + box.maxY) / 2, (box.minZ + box.maxZ) / 2)
    }

    private fun clear(blockers: VoxelWorld, eye: Vector3, point: Vector3): Boolean {
        val to = point - eye
        val distance = to.length()
        if (distance < 1e-3) return true
        return RayCaster.cast(blockers, emptyList(), eye, to * (1 / distance), distance - 1e-3).end == RayEnd.Clear
    }
}
