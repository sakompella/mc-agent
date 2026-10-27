package harness

import org.spongepowered.asm.service.IGlobalPropertyService
import org.spongepowered.asm.service.IPropertyKey

class OfflineProperties : IGlobalPropertyService {
    private data class Key(val name: String) : IPropertyKey

    private val values = HashMap<String, Any?>()

    override fun resolveKey(name: String): IPropertyKey = Key(name)

    @Suppress("UNCHECKED_CAST") // IPropertyKey's generic getProperty returns whatever type the caller asks for
    override fun <T> getProperty(key: IPropertyKey): T? = values[(key as Key).name] as T?

    override fun setProperty(key: IPropertyKey, value: Any?) {
        values[(key as Key).name] = value
    }

    @Suppress("UNCHECKED_CAST") // same generic contract as above
    override fun <T> getProperty(key: IPropertyKey, defaultValue: T): T = values.getOrDefault((key as Key).name, defaultValue) as T

    override fun getPropertyString(key: IPropertyKey, defaultValue: String?): String? = values[(key as Key).name]?.toString() ?: defaultValue
}
