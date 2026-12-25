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
import net.minecraft.world.level.block.state.BlockState
import net.minecraft.world.level.chunk.ChunkAccess
import net.minecraft.world.level.chunk.LevelChunkSection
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

    /** How many of the nearest entities get a line of sight tried. */
    private const val MAX_TRIED = 160

    /** Blocks along one side of a chunk section. */
    private const val SECTION = 16

    /** How far below the top of an entity's box its head is aimed at, as a fraction of the box's height. */
    private const val HEAD_DEPTH = 0.1

    /** A ray this short, in blocks, has no direction worth casting. */
    private const val DEGENERATE = 1e-3

    /** A block seen from the eye: its game id, its place and the point of it the ray reached. */
    private class Seen(val name: String, val pos: BlockPos, val point: Vector3)

    private class Scan(val level: Level, val at: Long, val eye: Vector3, val seen: List<Seen>) {
        /** Whether this scan still holds at [now] for a frame of [frameLevel] with the eye at [frameEye]. */
        fun covers(frameLevel: Level, frameEye: Vector3, now: Long) = level === frameLevel && now - at <= SCAN_NS && (frameEye - eye).length() <= MOVED
    }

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
        AroundReport(blocks, EntitySight(frame, eye, forward, origin, darken, nightVision).seen())
    }

    private fun blocksSeen(frame: HeightGridReader.DrawnFrame, eye: Vector3, darken: Int, nightVision: Boolean): List<Seen> {
        val now = System.nanoTime()
        val kept = scan
        if (kept != null && kept.covers(frame.level, eye, now)) return kept.seen
        val seen = scanBlocks(frame, eye, darken, nightVision)
        scan = Scan(frame.level, now, eye, seen)
        return seen
    }

    private fun scanBlocks(frame: HeightGridReader.DrawnFrame, eye: Vector3, darken: Int, nightVision: Boolean): List<Seen> {
        val candidates = OpenBlockScan(frame.level, eye).run()
        val world = LevelVoxels(frame.level, CollisionContext.of(frame.player), onlyDrawn = true)
        val sight = BlockSight(frame.level, world, eye, darken, nightVision)
        val found = HashMap<String, List<Pair<BlockCandidate, Vector3>>>()
        for ((name, nearest) in candidates) {
            found[name] = Around.places(nearest, sight::of)
        }
        return Around.nearestIds(found) { (candidate, _) -> candidate.distanceSquared }
            .map { (candidate, point) -> Seen(candidate.name, BlockPos(candidate.x, candidate.y, candidate.z), point) }
    }

    /**
     * For each block id within the radius, its nearest [Around.CANDIDATES_PER_ID] blocks that are drawn and have a face open to a block that does not occlude.
     */
    private class OpenBlockScan(private val level: Level, private val eye: Vector3) {
        private val limit = Around.RADIUS * Around.RADIUS
        private val names = IdentityHashMap<Block, String>()
        private val heaps = HashMap<String, PriorityQueue<BlockCandidate>>()
        private val low = max(level.minY, floor(eye.y - Around.VERTICAL).toInt())
        private val high = min(level.maxY, ceil(eye.y + Around.VERTICAL).toInt())
        private val pos = BlockPos.MutableBlockPos()

        fun run(): Map<String, List<BlockCandidate>> {
            for (chunkX in chunksAround(eye.x)) {
                for (chunkZ in chunksAround(eye.z)) {
                    level.getChunk(chunkX, chunkZ, ChunkStatus.FULL, false)?.let { chunk -> scanChunk(chunk, chunkX, chunkZ) }
                }
            }
            return heaps.mapValues { it.value.toList() }
        }

        private fun chunksAround(at: Double) = floor((at - Around.RADIUS) / SECTION).toInt()..floor((at + Around.RADIUS) / SECTION).toInt()

        private fun scanChunk(chunk: ChunkAccess, chunkX: Int, chunkZ: Int) {
            for (index in chunk.sections.indices) {
                val section = chunk.sections[index]
                val baseY = level.getSectionYFromSectionIndex(index) * SECTION
                if (!section.hasOnlyAir() && reachable(chunkX, baseY, chunkZ)) scanSection(section, chunkX, baseY, chunkZ)
            }
        }

        /** Whether any part of the section is within the scanned heights and the radius. */
        private fun reachable(chunkX: Int, baseY: Int, chunkZ: Int): Boolean {
            val inHeights = baseY + SECTION - 1 >= low && baseY <= high
            val distance =
                gap(eye.x, chunkX * SECTION.toDouble(), chunkX * SECTION.toDouble() + SECTION) +
                    gap(eye.y, baseY.toDouble(), baseY + SECTION.toDouble()) +
                    gap(eye.z, chunkZ * SECTION.toDouble(), chunkZ * SECTION.toDouble() + SECTION)
            return inHeights && distance <= limit
        }

        private fun scanSection(section: LevelChunkSection, chunkX: Int, baseY: Int, chunkZ: Int) {
            for (ly in 0 until SECTION) {
                val y = baseY + ly
                if (y in low..high) scanLayer(section, chunkX, chunkZ, ly, y)
            }
        }

        private fun scanLayer(section: LevelChunkSection, chunkX: Int, chunkZ: Int, ly: Int, y: Int) {
            val dy = y + 0.5 - eye.y
            for (lz in 0 until SECTION) {
                val z = chunkZ * SECTION + lz
                val dz = z + 0.5 - eye.z
                for (lx in 0 until SECTION) {
                    val state = section.getBlockState(lx, ly, lz)
                    val x = chunkX * SECTION + lx
                    val dx = x + 0.5 - eye.x
                    if (!state.isAir) consider(state, x, y, z, dx * dx + dy * dy + dz * dz)
                }
            }
        }

        private fun consider(state: BlockState, x: Int, y: Int, z: Int, distance: Double) {
            val name = if (distance > limit) "" else names.getOrPut(state.block) { GameIds.of(state.block).takeIf(Sight::isName).orEmpty() }
            val heap =
                if (name.isEmpty()) null else heaps.getOrPut(name) { PriorityQueue(Around.CANDIDATES_PER_ID + 1, compareByDescending { it.distanceSquared }) }
            if (heap != null && heap.hasRoomFor(distance) && isDrawnAndOpen(state, x, y, z)) {
                heap.add(BlockCandidate(name, x, y, z, distance))
                if (heap.size > Around.CANDIDATES_PER_ID) heap.poll()
            }
        }

        private fun PriorityQueue<BlockCandidate>.hasRoomFor(distance: Double) = size < Around.CANDIDATES_PER_ID || distance < peek().distanceSquared

        private fun isDrawnAndOpen(state: BlockState, x: Int, y: Int, z: Int) = isDrawn(state) && open(pos.set(x, y, z))

        /** Whether a block next to [at] lets sight in: it does not occlude. */
        private fun open(at: BlockPos.MutableBlockPos): Boolean {
            val x = at.x
            val y = at.y
            val z = at.z
            return Face.entries.any { face -> !level.getBlockState(at.set(x + face.dx, y + face.dy, z + face.dz)).canOcclude() }
        }

        /** The squared distance along one axis from [at] to the span [low] to [high]. */
        private fun gap(at: Double, low: Double, high: Double): Double {
            val d = if (at < low) low - at else if (at > high) at - high else 0.0
            return d * d
        }
    }

    /** Sight lines from the [eye] to the candidates of the scan, lit as the visible surfaces read judges. */
    private class BlockSight(
        private val level: Level,
        private val world: LevelVoxels,
        private val eye: Vector3,
        private val darken: Int,
        private val nightVision: Boolean,
    ) {
        /**
         * The point of [candidate] a ray from the eye reaches, aiming at its middle and then at the middle of each face that looks toward the eye; null when
         * none does, or the face is too dark.
         */
        fun of(candidate: BlockCandidate): Vector3? {
            val middle = Vector3(candidate.x + 0.5, candidate.y + 0.5, candidate.z + 0.5)
            val faces = Face.entries.filter { (eye.x - middle.x) * it.dx + (eye.y - middle.y) * it.dy + (eye.z - middle.z) * it.dz > 0.5 }
            val aims = listOf(middle) + faces.map { middle + Vector3(it.dx * 0.5, it.dy * 0.5, it.dz * 0.5) }
            return aims.firstNotNullOfOrNull { aim -> reach(candidate, aim) }
        }

        private fun reach(candidate: BlockCandidate, aim: Vector3): Vector3? {
            val to = aim - eye
            val distance = to.length()
            if (distance < DEGENERATE) return null
            val sample = RayCaster.cast(world, emptyList(), eye, to * (1 / distance), distance + 1.0)
            val stop = sample.stop ?: return null
            val litAt = litPlace(candidate, sample.end, stop) ?: return null
            return if (isLit(candidate, litAt, stop)) eye + sample.direction * sample.length else null
        }

        /** The place whose light shows [candidate] when the ray stopped at [stop], null when it stopped at something else. */
        private fun litPlace(candidate: BlockCandidate, end: RayEnd, stop: Stop): BlockPos? =
            when (stop) {
                is Stop.Block ->
                    if (candidate.isAt(stop.x, stop.y, stop.z))
                        (end as? RayEnd.Block)?.let { BlockPos(it.x + it.face.dx, it.y + it.face.dy, it.z + it.face.dz) }
                    else null
                is Stop.Fluid -> if (candidate.isAt(stop.x, stop.y, stop.z)) BlockPos(stop.x, stop.y, stop.z) else null
                is Stop.Entity -> null
            }

        private fun isLit(candidate: BlockCandidate, litAt: BlockPos, stop: Stop): Boolean {
            val state = level.getBlockState(BlockPos(candidate.x, candidate.y, candidate.z))
            val emits = state.lightEmission > 0 || (stop is Stop.Fluid && stop.kind == FluidKind.LAVA)
            return VisibleSurfaces.lit(level.getRawBrightness(litAt, darken), emits, nightVision)
        }
    }

    /**
     * The entities within the radius with a line of sight to the middle or the head of their box, at most [Around.PER_KIND] of each kind and [Around.MAX_KINDS]
     * kinds.
     */
    private class EntitySight(
        private val frame: HeightGridReader.DrawnFrame,
        private val eye: Vector3,
        private val forward: Vector3,
        private val origin: Vector3,
        private val darken: Int,
        private val nightVision: Boolean,
    ) {
        private val blockers: VoxelWorld
        private val perKind = HashMap<String, MutableList<AroundEntity>>()

        init {
            val world = LevelVoxels(frame.level, CollisionContext.of(frame.player), onlyDrawn = true)
            blockers = VoxelWorld { x, y, z -> world.at(x, y, z).sightBlocker }
        }

        fun seen(): List<AroundEntity> {
            nearest().forEach(::note)
            return perKind.values
                .sortedBy { kinds -> kinds.minOfOrNull { it.spot.blocks } ?: Double.MAX_VALUE }
                .filter { it.isNotEmpty() }
                .take(Around.MAX_KINDS)
                .flatten()
                .sortedBy { it.spot.blocks }
        }

        private fun nearest(): List<Entity> {
            val radius = Around.RADIUS
            val near = AABB(eye.x - radius, eye.y - radius, eye.z - radius, eye.x + radius, eye.y + radius, eye.z + radius)
            return frame.level
                .getEntities(null, near) { it !== frame.player && it !== frame.camera && !it.isRemoved && !it.isInvisibleTo(frame.player) }
                .map { it to (centre(it) - eye).length() }
                .filter { it.second <= radius }
                .sortedBy { it.second }
                .take(MAX_TRIED)
                .map { it.first }
        }

        private fun note(entity: Entity) {
            val kind = GameIds.of(entity.type).takeIf(Sight::isName) ?: return
            val named = perKind.getOrPut(kind) { ArrayList() }
            if (named.size < Around.PER_KIND) sighted(entity, kind)?.let { named.add(it) }
        }

        private fun sighted(entity: Entity, kind: String): AroundEntity? {
            val lit = VisibleSurfaces.lit(frame.level.getRawBrightness(entity.blockPosition(), darken), emits = false, nightVision = nightVision)
            val point = if (lit) aimPoints(entity).firstOrNull { clear(it) } else null
            return point?.let { AroundEntity(kind, Around.spot(eye, forward, it, placeOf(entity)), playerName(entity, (it - eye).length()), itemId(entity)) }
        }

        private fun aimPoints(entity: Entity): List<Vector3> {
            val box = drawnBox(entity)
            return listOf(
                Vector3((box.minX + box.maxX) / 2, (box.minY + box.maxY) / 2, (box.minZ + box.maxZ) / 2),
                Vector3((box.minX + box.maxX) / 2, box.maxY - HEAD_DEPTH * (box.maxY - box.minY), (box.minZ + box.maxZ) / 2),
            )
        }

        private fun placeOf(entity: Entity): Vector3 {
            val feet = entity.getPosition(frame.partialTick)
            return Vector3(Around.tenth(feet.x - origin.x), Around.tenth(feet.y), Around.tenth(feet.z - origin.z))
        }

        private fun itemId(entity: Entity) = (entity as? ItemEntity)?.item?.item?.let { GameIds.of(it) }?.takeIf(Sight::isName)

        private fun playerName(entity: Entity, distance: Double): String? =
            if (distance > SightReader.nameTagRange(entity)) null else (entity as? Player)?.gameProfile?.name()?.takeIf(Sight::isPlayerName)

        private fun drawnBox(entity: Entity): AABB = entity.boundingBox.move(entity.getPosition(frame.partialTick).subtract(entity.position()))

        private fun centre(entity: Entity): Vector3 {
            val box = drawnBox(entity)
            return Vector3((box.minX + box.maxX) / 2, (box.minY + box.maxY) / 2, (box.minZ + box.maxZ) / 2)
        }

        private fun clear(point: Vector3): Boolean {
            val to = point - eye
            val distance = to.length()
            return distance < DEGENERATE || RayCaster.cast(blockers, emptyList(), eye, to * (1 / distance), distance - DEGENERATE).end == RayEnd.Clear
        }
    }
}
