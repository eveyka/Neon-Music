import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

android {
    compileSdk = 36
    namespace = "com.neno.desktop"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        applicationId = "com.neno.desktop"
        minSdk = 26
        targetSdk = 36
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1002000").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.2.0")
    }
    signingConfigs {
        create("release") {
            val keystoreProps = Properties()
            val keystorePropsFile = listOf(
                file("keystore.properties"),
                rootProject.file("keystore.properties")
            ).firstOrNull { it.exists() }
            if (keystorePropsFile != null) {
                keystorePropsFile.inputStream().use { keystoreProps.load(it) }
            }

            val envKeystorePath = System.getenv("ANDROID_KEYSTORE_PATH")
                ?: (project.findProperty("NENO_RELEASE_STORE_FILE") as? String)
                ?: keystoreProps.getProperty("storeFile")
            val keystoreFile = listOfNotNull(
                envKeystorePath?.let { rootProject.file(it).takeIf { f -> f.exists() } ?: file(it) },
                file("neno-upload.keystore"),
                rootProject.file("neno-upload.keystore"),
                file("neno-release.keystore"),
                file("../neno-release.keystore"),
                rootProject.file("neno-release.keystore")
            ).firstOrNull { it.exists() }
            val releaseStorePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                ?: (project.findProperty("NENO_RELEASE_STORE_PASSWORD") as? String)
                ?: keystoreProps.getProperty("storePassword")
            val releaseKeyAlias = System.getenv("ANDROID_KEY_ALIAS")
                ?: (project.findProperty("NENO_RELEASE_KEY_ALIAS") as? String)
                ?: keystoreProps.getProperty("keyAlias")
            val releaseKeyPassword = System.getenv("ANDROID_KEY_PASSWORD")
                ?: (project.findProperty("NENO_RELEASE_KEY_PASSWORD") as? String)
                ?: keystoreProps.getProperty("keyPassword")

            if (
                keystoreFile != null &&
                !releaseStorePassword.isNullOrEmpty() &&
                !releaseKeyAlias.isNullOrEmpty() &&
                !releaseKeyPassword.isNullOrEmpty()
            ) {
                storeFile = keystoreFile
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
                enableV1Signing = true
                enableV2Signing = true
                enableV3Signing = true
            } else {
                val debugKeystore = signingConfigs.getByName("debug")
                storeFile = debugKeystore.storeFile
                storePassword = debugKeystore.storePassword
                keyAlias = debugKeystore.keyAlias
                keyPassword = debugKeystore.keyPassword
                enableV1Signing = true
                enableV2Signing = true
                enableV3Signing = true
            }
        }
    }
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {
                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            manifestPlaceholders["usesCleartextTraffic"] = "false"
            signingConfig = signingConfigs.getByName("release")
            isDebuggable = false
            isJniDebuggable = false
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                *fileTree(".") { include("**/*.pro") }
                    .plus(getDefaultProguardFile("proguard-android-optimize.txt"))
                    .toList().toTypedArray()
            )
            packaging {
                resources {
                    excludes += setOf(
                        "META-INF/DEPENDENCIES",
                        "META-INF/LICENSE",
                        "META-INF/LICENSE.txt",
                        "META-INF/NOTICE",
                        "META-INF/NOTICE.txt",
                        "META-INF/*.kotlin_module",
                        "**/*.kotlin_builtins",
                        "**/*.kotlin_metadata",
                        "DebugProbesKt.bin",
                        "kotlin-tooling-metadata.json",
                    )
                }
            }
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }
    kotlinOptions {
        jvmTarget = "11"
        freeCompilerArgs += listOf("-opt-in=kotlin.RequiresOptIn")
    }
    buildFeatures {
        buildConfig = true
    }
    splits {
        abi {
            isEnable = true
            reset()
            include("arm64-v8a", "armeabi-v7a", "x86_64")
            isUniversalApk = true
        }
    }
    packaging {
        jniLibs {
            useLegacyPackaging = true
        }
    }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.lifecycle:lifecycle-process:2.10.0")
    implementation("androidx.media:media:1.7.0")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

apply(from = "tauri.build.gradle.kts")