package dev.lamo

import java.util.IdentityHashMap
import java.util.PriorityQueue
import net.minecraft.core.BlockPos
import net.minecraft.world.level.BlockGetter
import net.minecraft.world.level.block.Block
import net.minecraft.world.level.block.Blocks
import net.minecraft.world.level.block.state.BlockState

/**
 * For each block id within the radius, its nearest [Around.CANDIDATES_PER_ID] blocks that are drawn and have a face open to a block that does not occlude.
 * Where the frame draws only a fluid, that is the fluid's id, of which the nearest [Around.FLUID_CANDIDATES] are kept, and a face against the same fluid is not
 * open: the game draws none there.
 */
internal class BlockCandidates(private val level: BlockGetter) {
    private val limit = Around.RADIUS * Around.RADIUS
    private val names = IdentityHashMap<BlockState, String>()
    private val heaps = HashMap<String, PriorityQueue<BlockCandidate>>()
    private val pos = BlockPos.MutableBlockPos()

    fun nearest(): Map<String, List<BlockCandidate>> = heaps.mapValues { it.value.toList() }

    /** Takes the block [state] at ([x], [y], [z]), whose squared distance from the eye is [distance], if it is a candidate. */
    fun consider(state: BlockState, x: Int, y: Int, z: Int, distance: Double) {
        val name = if (distance > limit) "" else names.getOrPut(state) { shownBlock(state)?.let(GameIds::of)?.takeIf(Sight::isName).orEmpty() }
        val heap =
            if (name.isEmpty()) null else heaps.getOrPut(name) { PriorityQueue(Around.CANDIDATES_PER_ID + 1, compareByDescending { it.distanceSquared }) }
        val most = if (isDrawn(state)) Around.CANDIDATES_PER_ID else Around.FLUID_CANDIDATES
        if (heap != null && heap.hasRoomFor(distance, most) && isOpen(state, x, y, z)) {
            heap.add(BlockCandidate(name, x, y, z, distance))
            if (heap.size > most) heap.poll()
        }
    }

    private fun PriorityQueue<BlockCandidate>.hasRoomFor(distance: Double, most: Int) = size < most || distance < peek().distanceSquared

    /** Whether a block next to [state]'s place at ([x], [y], [z]) lets sight in to it. */
    private fun isOpen(state: BlockState, x: Int, y: Int, z: Int): Boolean {
        val onlyFluid = if (isDrawn(state)) null else state.fluidState.type
        return Face.entries.any { face ->
            val next = level.getBlockState(pos.set(x + face.dx, y + face.dy, z + face.dz))
            !next.canOcclude() && (onlyFluid == null || !next.fluidState.type.isSame(onlyFluid))
        }
    }

    /**
     * The block whose id says what the frame shows of [state]: its own if it is drawn, else its fluid's (water, lava, a bubble column), null if it has none.
     */
    private fun shownBlock(state: BlockState): Block? =
        if (isDrawn(state)) state.block else state.fluidState.createLegacyBlock().block.takeIf { it != Blocks.AIR }
}

/** A ray this short, in blocks, has no direction worth casting. */
internal const val DEGENERATE = 1e-3

/** Sight lines from the [eye] to the candidates of the scan, lit as the visible surfaces read judges. */
internal class BlockSight(
    private val level: BlockGetter,
    private val world: VoxelWorld,
    private val eye: Vector3,
    private val brightness: (BlockPos) -> Int,
    private val nightVision: Boolean,
) {
    /**
     * The point of [candidate] a ray from the eye reaches, aiming at its middle and then at the middle of each face that looks toward the eye; null when none
     * does, or the face is too dark. A fluid's top face is its surface: over flat ground a ray to the top of its block space passes above it.
     */
    fun of(candidate: BlockCandidate): Vector3? {
        val drawn = isDrawn(level.getBlockState(BlockPos(candidate.x, candidate.y, candidate.z)))
        val height = if (drawn) 1.0 else world.at(candidate.x, candidate.y, candidate.z).fluid?.surface ?: 1.0
        val middle = Vector3(candidate.x + 0.5, candidate.y + height / 2, candidate.z + 0.5)
        val centres = Face.entries.map { middle + Vector3(it.dx * 0.5, it.dy * height / 2, it.dz * 0.5) to it }
        val facing = centres.filter { (at, face) -> (eye.x - at.x) * face.dx + (eye.y - at.y) * face.dy + (eye.z - at.z) * face.dz > 0 }
        val aims = listOf(middle) + facing.map { it.first }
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
                if (candidate.isAt(stop.x, stop.y, stop.z)) (end as? RayEnd.Block)?.let { BlockPos(it.x + it.face.dx, it.y + it.face.dy, it.z + it.face.dz) }
                else null
            is Stop.Fluid -> if (candidate.isAt(stop.x, stop.y, stop.z)) BlockPos(stop.x, stop.y, stop.z) else null
            is Stop.Entity -> null
        }

    private fun isLit(candidate: BlockCandidate, litAt: BlockPos, stop: Stop): Boolean {
        val state = level.getBlockState(BlockPos(candidate.x, candidate.y, candidate.z))
        val emits = state.lightEmission > 0 || (stop is Stop.Fluid && stop.kind == FluidKind.LAVA)
        return VisibleSurfaces.lit(brightness(litAt), emits, nightVision)
    }
}
