package dev.lamo

/** Renderer/pose bounds may not enclose equipment and animation exactly. Add half a block on every face. */
object EntityOcclusion {
    const val PADDING = 0.5

    /** A rotated body can extend along either horizontal axis, unlike its current pose's physics box. */
    fun rotatedPose(position: Vector3, extent: Double) =
        Box(
            position.x - extent,
            position.y - extent,
            position.z - extent,
            position.x + extent,
            position.y + extent,
            position.z + extent,
        )

    fun bounds(box: Box) =
        Box(
            box.minX - PADDING,
            box.minY - PADDING,
            box.minZ - PADDING,
            box.maxX + PADDING,
            box.maxY + PADDING,
            box.maxZ + PADDING,
        )
}
