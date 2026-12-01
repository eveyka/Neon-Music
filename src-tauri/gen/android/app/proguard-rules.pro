# R8 optimization & keep rules for Neon Music Android App
-keepattributes Exceptions,InnerClasses,Signature,Deprecated,*Annotation*,EnclosingMethod,JavascriptInterface

# Keep essential Android component entry points, companions, and native-invoked methods/fields
-keep public class com.neno.desktop.MainActivity extends android.app.Activity { *; }
-keep class com.neno.desktop.MainActivity$Companion { *; }
-keep public class com.neno.desktop.MediaPlaybackService extends android.app.Service { *; }
-keep class com.neno.desktop.MediaPlaybackService$Companion { *; }
-keep public class com.neno.desktop.TauriActivity { *; }
-keep class com.neno.desktop.Rust { *; }

# Keep all Tauri runtime classes and native bridge plugins
-keep class app.tauri.** { *; }
-keep interface app.tauri.** { *; }

# Keep all JavascriptInterface annotations, bridge class, and JNI methods for WebView <-> Rust Bridge
-keep class com.neno.desktop.MainActivity$WebAppInterface { *; }
-keepclassmembers class * {
    native <methods>;
    @android.webkit.JavascriptInterface <methods>;
}

# Keep AndroidX Media, MediaSession, and Notifications classes
-keep class androidx.media.** { *; }
-keep class android.support.v4.media.** { *; }
-keep class androidx.webkit.** { *; }
-keep class androidx.core.app.** { *; }
-dontwarn androidx.webkit.**
-dontwarn android.support.v4.media.**