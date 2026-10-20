package dev.lamo.mixin

import net.minecraft.client.gui.screens.inventory.AbstractRecipeBookScreen
import net.minecraft.client.gui.screens.recipebook.RecipeBookComponent
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.gen.Accessor

@Mixin(AbstractRecipeBookScreen::class)
interface RecipeBookScreenAccessor {
    @Accessor("widthTooNarrow")
    fun lamoWidthTooNarrow(): Boolean

    @Accessor("recipeBookComponent")
    fun lamoRecipeBook(): RecipeBookComponent<*>
}
