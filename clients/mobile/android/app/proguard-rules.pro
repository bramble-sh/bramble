# R8 shrinks and optimizes the release build but renames nothing: stack traces stay readable, and
# nothing that finds code by name can miss it.
-dontobfuscate

# JNA calls into libvault_crypto by reflection: Native.register binds the uniffi bindings'
# `external fun` declarations by name, reads Structure fields by name, and finds Callback methods
# by reflection. Keep both whole.
-keep class com.sun.jna.** { *; }
-keep class uniffi.** { *; }

# JNA's desktop-only window helpers (Native$AWT) name java.awt classes that Android doesn't have.
# Nothing on Android calls them.
-dontwarn java.awt.**
