package dev.lamo

/**
 * The name of what the grid's rays met on top of each column (ADR-0030): the display name of the block face or fluid surface where the highest ray ended in
 * that column. Entities never name a column (their boxes are masks, not drawn surfaces), nor does a ray that ended clear or inside a block, nor a block face
 * seen from below (a roof is not on top of the column).
 */
object ColumnNames {
    /** What stopped the highest ray in a column: the display name, and whether it is a fluid's surface, which the grid gives no height (ADR-0030). */
    data class Top(val name: String, val fluid: Boolean)

    private class Highest(val y: Double, val top: Top)

    /**
     * [nameOf] gives the display name of the block or fluid a ray stopped on, or null when there is none to give (a block the game does not draw). It is asked
     * at most once per stop, and only for block and fluid stops. A name that is not a plain display name ([Sight.isName]) is as good as none, so the highest
     * ray whose stop has a name decides. Equal heights go to the name that sorts first, so the order of the rays does not matter (a block and a fluid of the
     * same name cannot tie: a fluid goes first).
     */
    fun topNames(rays: Iterable<RaySample>, nameOf: (Stop) -> String?): Map<BlockColumn, Top> {
        val asked = HashMap<Stop, String?>()
        val highest = HashMap<BlockColumn, Highest>()
        for (ray in rays) {
            val stop = ray.stop ?: continue
            val column = surfaceColumn(ray) ?: continue
            if (stop !in asked) asked[stop] = nameOf(stop)?.takeIf(Sight::isName)
            val name = asked[stop] ?: continue
            val y = ray.eye.y + ray.direction.y * ray.length
            val candidate = Top(name, fluid = stop is Stop.Fluid)
            val current = highest[column]
            if (current == null || y > current.y || (y == current.y && candidate.isBefore(current.top))) highest[column] = Highest(y, candidate)
        }
        return highest.mapValues { it.value.top }
    }

    private fun Top.isBefore(other: Top) = name < other.name || (name == other.name && fluid && !other.fluid)

    /**
     * The column of the block face or fluid the ray ended on; null for an entity, a ray that ended clear, one that started inside a block, and a block face
     * seen from below.
     */
    private fun surfaceColumn(ray: RaySample): BlockColumn? =
        when (val stop = ray.stop) {
            is Stop.Block -> if ((ray.end as? RayEnd.Block)?.face?.let { it != Face.DOWN } == true) BlockColumn(stop.x, stop.z) else null
            is Stop.Fluid -> BlockColumn(stop.x, stop.z)
            is Stop.Entity,
            null -> null
        }
}
