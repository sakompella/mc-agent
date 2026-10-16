package dev.lamo.feed

import net.minecraft.client.Minecraft
import net.minecraft.client.multiplayer.ClientLevel
import net.minecraft.commands.arguments.blocks.BlockStateParser
import net.minecraft.core.BlockPos
import net.minecraft.core.registries.BuiltInRegistries
import net.minecraft.world.entity.EntityType
import net.minecraft.world.level.EmptyBlockGetter
import net.minecraft.world.level.block.Block
import net.minecraft.world.level.chunk.status.ChunkStatus

/** The client level as a [FeedWorld]. Not unit tested: it needs the running game, and holds no logic beyond calling it. */
internal class MinecraftFeedWorld(val level: ClientLevel, private val mc: Minecraft) : FeedWorld {
    override val dimension: String = level.dimension().identifier().toString()
    override val minY: Int = level.minY
    override val height: Int = level.height

    override fun loadedColumns(): List<ColumnPos> {
        val player = mc.player ?: return emptyList()
        val centerX = Math.floor(player.x).toInt() shr 4
        val centerZ = Math.floor(player.z).toInt() shr 4
        val radius = mc.options.renderDistance().get() + CACHE_MARGIN_CHUNKS
        val columns = ArrayList<ColumnPos>()
        for (cx in centerX - radius..centerX + radius) {
            for (cz in centerZ - radius..centerZ + radius) {
                if (level.chunkSource.getChunk(cx, cz, ChunkStatus.FULL, false) != null) columns.add(ColumnPos(cx, cz))
            }
        }
        return columns
    }

    override fun section(key: SectionKey): SectionContent? {
        val chunk = level.chunkSource.getChunk(key.cx, key.cz, ChunkStatus.FULL, false) ?: return null
        val section = chunk.sections.getOrNull(key.sy - level.minSectionY) ?: return null
        if (section.hasOnlyAir()) return SectionContent.Air
        val states = section.states
        val ids = IntArray(SECTION_BLOCKS)
        var previous = states.get(0, 0, 0)
        var previousId = Block.getId(previous)
        var i = 0
        for (y in 0 until 16) {
            for (z in 0 until 16) {
                for (x in 0 until 16) {
                    val state = states.get(x, y, z)
                    if (state !== previous) {
                        previous = state
                        previousId = Block.getId(state)
                    }
                    ids[i++] = previousId
                }
            }
        }
        val biome = section.getNoiseBiome(2, 2, 2).unwrapKey().map { it.identifier().toString() }.orElse("")
        return SectionContent.Blocks(biome, ids)
    }

    override fun paletteEntry(id: Int): PaletteEntry {
        val state = Block.stateById(id)
        return PaletteEntry(id, BlockStateParser.serialize(state), state.isSolidRender, state.getMapColor(EmptyBlockGetter.INSTANCE, BlockPos.ZERO).col)
    }

    override fun entityTypeName(type: Int): String = EntityType.getKey(BuiltInRegistries.ENTITY_TYPE.byId(type)).toString()

    override fun entities(): List<EntityRecord> = level.entitiesForRendering().filter { it !== mc.player }.map {
        EntityRecord(it.id, BuiltInRegistries.ENTITY_TYPE.getId(it.type), it.x.toFloat(), it.y.toFloat(), it.z.toFloat(), it.yRot, it.xRot)
    }

    override fun pose(): FeedMessage.Pose? = mc.player?.let { FeedMessage.Pose(it.x, it.y, it.z, it.yRot, it.xRot) }

    private companion object {
        /** The client keeps chunks out to the render distance plus this many (`ClientChunkCache.calculateStorageRange`). */
        const val CACHE_MARGIN_CHUNKS = 3
    }
}

/** The world of the game's current client level; one [MinecraftFeedWorld] per level. */
internal object MinecraftWorlds : () -> FeedWorld? {
    private var world: MinecraftFeedWorld? = null

    override fun invoke(): FeedWorld? {
        val mc = Minecraft.getInstance()
        val level = mc.level
        if (level == null) {
            world = null
            return null
        }
        return world?.takeIf { it.level === level } ?: MinecraftFeedWorld(level, mc).also { world = it }
    }
}
