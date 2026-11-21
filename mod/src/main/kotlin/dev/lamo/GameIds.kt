package dev.lamo

import net.minecraft.core.registries.BuiltInRegistries
import net.minecraft.resources.Identifier
import net.minecraft.world.entity.EntityType
import net.minecraft.world.item.Item
import net.minecraft.world.level.block.Block

/**
 * What a block, an item or an entity type is called on the wire: its registry id without the `minecraft:` namespace (`iron_ore`, `oak_log`, `zombie`), not the
 * name the game shows, which depends on the client's language. An id from another namespace keeps it (`mod:thing`), which [Sight.isName] does not pass, so the
 * reads that check names leave it out.
 */
internal object GameIds {
    fun of(block: Block): String = of(BuiltInRegistries.BLOCK.getKey(block))

    fun of(item: Item): String = of(BuiltInRegistries.ITEM.getKey(item))

    fun of(type: EntityType<*>): String = of(BuiltInRegistries.ENTITY_TYPE.getKey(type))

    internal fun of(key: Identifier): String = if (key.namespace == "minecraft") key.path else key.toString()
}
