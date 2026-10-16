package dev.lamo.feed

import dev.hegel.Generator
import dev.hegel.Generators.booleans
import dev.hegel.Generators.composite
import dev.hegel.Generators.doubles
import dev.hegel.Generators.floats
import dev.hegel.Generators.integers
import dev.hegel.Generators.lists
import dev.hegel.Generators.longs
import dev.hegel.Generators.oneOf
import dev.hegel.Generators.sets
import dev.hegel.Generators.text
import dev.hegel.TestCase

internal object FeedGenerators {
    private val u16 = integers().min(0).max(0xFFFF)
    private val str = text().maxSize(200)

    private fun <T> list(item: Generator<T>, max: Int = 40) = lists(item).maxSize(max)

    private val paletteEntry = composite<PaletteEntry> { tc: TestCase -> PaletteEntry(tc.draw(integers()), tc.draw(str), tc.draw(booleans()), tc.draw(integers())) }
    private val entityRecord = composite<EntityRecord> { tc: TestCase ->
        EntityRecord(tc.draw(integers()), tc.draw(u16), tc.draw(floats()), tc.draw(floats()), tc.draw(floats()), tc.draw(floats()), tc.draw(floats()))
    }

    /** Any message the format can carry, with every field over its whole wire range. */
    val message: Generator<FeedMessage> = oneOf(
        composite<FeedMessage> { tc: TestCase -> FeedMessage.Hello(tc.draw(str), tc.draw(integers()), tc.draw(integers())) },
        composite<FeedMessage> { tc: TestCase -> FeedMessage.Palette(tc.draw(list(paletteEntry))) },
        composite<FeedMessage> { tc: TestCase ->
            FeedMessage.Section(
                tc.draw(integers()), tc.draw(integers()), tc.draw(integers()), tc.draw(str), tc.draw(list(integers(), 300)).toIntArray(),
                tc.draw(integers().min(0).max(255)), tc.draw(list(longs(), 300)).toLongArray(),
            )
        },
        composite<FeedMessage> { tc: TestCase -> FeedMessage.Clear(tc.draw(integers()), tc.draw(integers()), tc.draw(integers())) },
        composite<FeedMessage> { tc: TestCase -> FeedMessage.Unload(tc.draw(integers()), tc.draw(integers())) },
        composite<FeedMessage> { tc: TestCase -> FeedMessage.EntityTypes(tc.draw(list(composite<EntityTypeName> { t: TestCase -> EntityTypeName(t.draw(u16), t.draw(str)) }))) },
        composite<FeedMessage> { tc: TestCase -> FeedMessage.Entities(tc.draw(list(entityRecord))) },
        composite<FeedMessage> { tc: TestCase -> FeedMessage.Pose(tc.draw(doubles()), tc.draw(doubles()), tc.draw(doubles()), tc.draw(floats()), tc.draw(floats())) },
        composite<FeedMessage> { tc: TestCase -> FeedMessage.SnapshotDone(tc.draw(integers())) },
    )

    /** A section's 4096 block ids with exactly [paletteSize] distinct values, in any layout. */
    fun blockIds(tc: TestCase, paletteSize: Int): IntArray {
        val palette = tc.draw(sets(integers().min(0)).minSize(paletteSize).maxSize(paletteSize)).toList()
        val places = tc.draw(sets(integers().min(0).max(SECTION_BLOCKS - 1)).minSize(paletteSize).maxSize(paletteSize)).toList()
        val filler = tc.draw(lists(integers().min(0).max(paletteSize - 1)).minSize(SECTION_BLOCKS).maxSize(SECTION_BLOCKS))
        val ids = IntArray(SECTION_BLOCKS) { palette[filler[it]] }
        places.forEachIndexed { k, place -> ids[place] = palette[k] }
        return ids
    }
}
