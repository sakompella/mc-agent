package dev.lamo

import kotlin.math.asin
import kotlin.math.atan2
import kotlin.math.roundToInt
import kotlin.math.sqrt

/**
 * One patch of block surface the frame draws (ADR-0030, visible block surfaces): the game id of the block or fluid seen at screen-adjacent samples of
 * [VisibleSurfaces]' grid, the [box] of the frame those samples' cells span, how many cells ([cells]) carried it, the camera [turn] that puts the patch's
 * middle sample under the crosshair (degrees, positive yaw right, positive pitch down), and that sample's distance in whole blocks only up to [Sight.NEAR], as
 * the crosshair gives it. The box is where the samples were, not a claim about every pixel in it.
 */
class SurfacePatch(val name: String, val box: ScreenBox, val cells: Int, val yaw: Int, val pitch: Int, val blocks: Int?) {
    init {
        require(Sight.isName(name)) { "not a game id: $name" }
        require(cells in 1..VisibleSurfaces.CELLS) { "a patch spans 1 to ${VisibleSurfaces.CELLS} cells" }
        require(yaw in -180..180 && pitch in -180..180) { "not a turn: $yaw $pitch" }
        require(blocks == null || blocks in 1..Sight.NEAR) { "a distance is whole blocks from 1 to ${Sight.NEAR}" }
    }

    fun wire(): Map<String, Any> = buildMap {
        put("name", name)
        put("box", box.wire())
        put("cells", cells)
        put("turn", mapOf("yaw" to yaw, "pitch" to pitch))
        blocks?.let { put("blocks", it) }
    }
}

/** What GET /visible-surfaces may say: at most [VisibleSurfaces.MAX_SURFACES] patches, the most cells first. The whole allow-list. */
class SurfacesReport(val surfaces: List<SurfacePatch>) {
    init {
        require(surfaces.size <= VisibleSurfaces.MAX_SURFACES) { "at most ${VisibleSurfaces.MAX_SURFACES} surfaces" }
    }

    fun wire(): Map<String, Any> = mapOf("surfaces" to surfaces.map { it.wire() })
}

/**
 * The visible-surfaces read, from what the frame draws: one ray through the centre of each cell of an [ACROSS] by [DOWN] grid over the screen, stopped at the
 * first drawn surface. A sample is a name only when [SurfacesReader] judged it readable; everything else (masked, entity, sky, too far, too dark, not yet
 * meshed) is null and splits patches. Same-name samples merge only with their four grid neighbours. No Minecraft type, so it can be tested alone.
 */
object VisibleSurfaces {
    const val ACROSS = 32
    const val DOWN = 18
    const val CELLS = ACROSS * DOWN
    const val MAX_SURFACES = 16

    /** The smallest apparent size of one block, in source-frame pixels, at which its face counts as readable: the entities read's minimum. */
    const val MIN_BLOCK_PIXELS = Sight.MIN_ENTITY_PIXELS

    /** The farthest any ray goes, whatever the fog and the frame's size allow. */
    const val MAX_LENGTH = 96.0

    /** The least light (the larger of block light and sky light less the sky's darkening, 0 to 15) at which a face that gives no light is readable. */
    const val MIN_LIGHT = 4

    /** Cell centres, row by row from the top left, in normalized device coordinates. */
    val POINTS: List<Pair<Double, Double>> =
        (0 until DOWN).flatMap { row ->
            val y = 1 - (2 * row + 1.0) / DOWN
            (0 until ACROSS).map { col -> (2 * col + 1.0) / ACROSS - 1 to y }
        }

    /** Whether a face lit by [light] is bright enough to tell what it is: it gives light itself ([emits]), the player has night vision, or [MIN_LIGHT]. */
    fun lit(light: Int, emits: Boolean, nightVision: Boolean) = emits || nightVision || light >= MIN_LIGHT

    /**
     * How far a ray goes: as far as the frame draws ([range]), but no farther than where one block spans [MIN_BLOCK_PIXELS] of a frame [height] pixels high
     * drawn with [view], nor [MAX_LENGTH].
     */
    fun length(view: FrameView, height: Int, range: Double): Double {
        val centre = view.direction(0.0, 0.0)
        val top = view.direction(0.0, 1.0)
        val cos = (centre.x * top.x + centre.y * top.y + centre.z * top.z).coerceIn(-1.0, 1.0)
        val tanHalf = sqrt(1 - cos * cos) / cos
        val focal = height / (2 * tanHalf)
        return minOf(range, focal / MIN_BLOCK_PIXELS, MAX_LENGTH)
    }

    /**
     * The patches the frame drawn with [view] shows: one ray per [POINTS] entry not under [mask], cast through [world] and [entities] for [length] blocks,
     * named by [nameOf] (null for anything not legible).
     */
    fun read(view: FrameView, world: VoxelWorld, entities: List<Box>, mask: ScreenMask, length: Double, nameOf: (RaySample) -> String?): SurfacesReport {
        val samples = POINTS.map { point ->
            if (mask.covers(point)) null else RayCaster.cast(world, entities, view.eye, view.direction(point.first, point.second), length)
        }
        return report(samples.map { it?.let(nameOf) }, samples.map { it?.length ?: 0.0 }, view)
    }

    /**
     * The patches of [names] (one per [POINTS] entry, null for unknown), with [distances] the ray length of each sample, the most cells first. [view] gives the
     * turn to each patch's middle sample: the sample nearest the mean of its cells.
     */
    fun report(names: List<String?>, distances: List<Double>, view: FrameView): SurfacesReport {
        require(names.size == CELLS && distances.size == CELLS)
        val forward = angles(view.direction(0.0, 0.0))
        val patchOf = IntArray(CELLS) { -1 }
        val patches = ArrayList<List<Int>>()
        for (start in 0 until CELLS) {
            val name = names[start]
            if (name == null || patchOf[start] >= 0 || !Sight.isName(name)) continue
            val cells = ArrayList<Int>()
            val queue = ArrayDeque(listOf(start))
            patchOf[start] = patches.size
            while (queue.isNotEmpty()) {
                val cell = queue.removeFirst()
                cells.add(cell)
                for (next in neighbours(cell)) {
                    if (patchOf[next] < 0 && names[next] == name) {
                        patchOf[next] = patches.size
                        queue.add(next)
                    }
                }
            }
            patches.add(cells)
        }
        val surfaces =
            patches.sortedWith(compareByDescending<List<Int>> { it.size }.thenBy { it.min() }).take(MAX_SURFACES).map { cells ->
                val meanCol = cells.sumOf { it % ACROSS }.toDouble() / cells.size
                val meanRow = cells.sumOf { it / ACROSS }.toDouble() / cells.size
                val middle = cells.minWith(compareBy<Int> { square(it % ACROSS - meanCol) + square(it / ACROSS - meanRow) }.thenBy { it })
                val (x, y) = POINTS[middle]
                val (yaw, pitch) = angles(view.direction(x, y))
                SurfacePatch(
                    checkNotNull(names[middle]),
                    ScreenBox(
                        cells.minOf { it % ACROSS }.toDouble() / ACROSS,
                        cells.minOf { it / ACROSS }.toDouble() / DOWN,
                        (cells.maxOf { it % ACROSS } + 1).toDouble() / ACROSS,
                        (cells.maxOf { it / ACROSS } + 1).toDouble() / DOWN,
                    ),
                    cells.size,
                    wrap(yaw - forward.first).roundToInt(),
                    (pitch - forward.second).roundToInt(),
                    Sight.wholeBlocks(distances[middle]),
                )
            }
        return SurfacesReport(surfaces)
    }

    private fun neighbours(cell: Int): List<Int> {
        val col = cell % ACROSS
        val row = cell / ACROSS
        return buildList {
            if (col > 0) add(cell - 1)
            if (col < ACROSS - 1) add(cell + 1)
            if (row > 0) add(cell - ACROSS)
            if (row < DOWN - 1) add(cell + ACROSS)
        }
    }

    private fun square(v: Double) = v * v

    /** The game's yaw and pitch of a unit [direction]: yaw 0 faces south (+z) and grows turning right, pitch grows looking down. */
    internal fun angles(direction: Vector3): Pair<Double, Double> =
        Math.toDegrees(atan2(-direction.x, direction.z)) to Math.toDegrees(asin((-direction.y).coerceIn(-1.0, 1.0)))

    internal fun wrap(degrees: Double): Double = ((degrees + HALF_TURN_DEGREES + FULL_TURN_DEGREES) % FULL_TURN_DEGREES) - HALF_TURN_DEGREES
}
