package dev.lamo.mixin

import dev.lamo.feed.ViewerFeed
import net.minecraft.client.multiplayer.ClientLevel
import net.minecraft.core.BlockPos
import net.minecraft.world.level.ChunkPos
import net.minecraft.world.level.block.state.BlockState
import net.minecraft.world.level.chunk.LevelChunk
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo

@Mixin(ClientLevel::class)
class ViewerFeedLevelMixin {
    @Inject(require = 1, method = ["unload"], at = [At("HEAD")])
    private fun `lamo$feedUnload`(chunk: LevelChunk, ci: CallbackInfo) {
        ViewerFeed.columnUnloaded(chunk.pos.x, chunk.pos.z)
    }

    @Inject(require = 1, method = ["onChunkLoaded"], at = [At("HEAD")])
    private fun `lamo$feedLoaded`(pos: ChunkPos, ci: CallbackInfo) {
        ViewerFeed.columnLoaded(pos.x, pos.z)
    }

    @Inject(
        require = 1,
        method = ["setBlocksDirty(Lnet/minecraft/core/BlockPos;Lnet/minecraft/world/level/block/state/BlockState;Lnet/minecraft/world/level/block/state/BlockState;)V"],
        at = [At("HEAD")],
    )
    private fun `lamo$feedBlockChanged`(pos: BlockPos, oldState: BlockState, newState: BlockState, ci: CallbackInfo) {
        ViewerFeed.sectionDirty(pos.x shr 4, pos.y shr 4, pos.z shr 4)
    }
}
