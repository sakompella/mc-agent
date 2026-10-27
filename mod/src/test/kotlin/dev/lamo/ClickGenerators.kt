package dev.lamo

import dev.hegel.Generators.booleans
import dev.hegel.Generators.composite
import dev.hegel.Generators.doubles
import dev.hegel.Generators.longs
import dev.hegel.Generators.sampledFrom
import dev.hegel.TestCase

internal val fractions = doubles().min(0.0).max(1.0)

/** Point clicks with either button, shift or not, and the number of a screen. */
internal val clicks =
    composite<ClickRequest> { tc: TestCase ->
        ClickRequest(
            ClickTarget.Point(tc.draw(fractions), tc.draw(fractions)),
            tc.draw(sampledFrom(ClickButton.entries)),
            tc.draw(booleans()),
            tc.draw(longs().min(1).max(1_000_000)),
        )
    }

internal val slotClicks =
    composite<ClickRequest> { tc: TestCase ->
        ClickRequest(
            ClickTarget.Slot(tc.draw(dev.hegel.Generators.integers().min(0).max(999))),
            tc.draw(sampledFrom(ClickButton.entries)),
            tc.draw(booleans()),
            tc.draw(longs().min(1).max(1_000_000)),
        )
    }
