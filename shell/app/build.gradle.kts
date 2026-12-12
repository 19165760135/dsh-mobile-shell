// shell/app/build.gradle.kts -- the shell app itself.
//
// Design settled by measurement (2026-08-06):
//   * applicationId = "dsh.mobile" -- exactly 10 characters. The runtime has the Termux prefix baked in
//     ("/data/data/com.termux" = 19 chars); ours is "/data/data/dsh.mobile" = 19 chars too, so patch-prefix.mjs
//     replaces it byte-for-byte and nothing shifts inside fixed-length ELF string tables ("com.termux" and
//     "dsh.mobile" are both 10 characters).
//   * The node binary goes to jniLibs NAMED libnode.so, because Android only extracts files matching lib*.so
//     and only the extracted native lib dir is executable on Android 10+ (writing to the app's data dir and
//     exec'ing from there is blocked). extractNativeLibs=true keeps legacy extraction on, which is what we need.
//   * The 9 runtime libraries go to ASSETS and get copied on first run into the app's private dir, whose path
//     matches the patched rpath exactly (/data/data/dsh.mobile/files/usr/lib). Asset names may contain "libz.so.1"
//     which jniLibs would refuse to extract -- another reason they are assets, not jniLibs.
plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "dsh.mobile"
    compileSdk = 35

    defaultConfig {
        applicationId = "dsh.mobile"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0-p2"
        ndk { abiFilters += listOf("arm64-v8a") }
    }

    // Keep native libs as real extracted files (needed so libnode.so can be exec'ed).
    packaging {
        jniLibs { useLegacyPackaging = true }
        resources { excludes += setOf("META-INF/*.kotlin_module") }
    }

    // The bundled DSH payload ships as a ZIP inside the APK, and it must NOT be compressed again by the APK.
    //
    // Measured, twice: the first launch after an install sat at "asset stream open, unpacking" with the file count
    // frozen and not one entry extracted, for minutes -- and it reproduced today with the boot-stage log naming the
    // exact spot. Reading a COMPRESSED asset through AssetManager gives a stream that inflates in tiny chunks, and
    // feeding that into a ZipInputStream means two inflate layers over 54 MB; that is the stall, not the writing.
    // A zip of 20k files is already compressed, so storing it costs almost nothing and turns the read into a copy.
    androidResources {
        noCompress += "zip"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            // Debug signing for P2: the acceptance build only has to install and run.
            signingConfig = signingConfigs.getByName("debug")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

// ---------------------------------------------------------------------------------------------------------
// Dependencies. Shizuku is the P4 "privileged tier": its API and provider come from Maven Central under the
// group dev.rikka.shizuku (note: the group is dev.rikka.shizuku but the JAVA package inside is rikka.shizuku,
// measured by unzipping api-13.1.5.aar). Version 13.1.5 is the newest published; the phone's Shizuku service
// reports 13.6.0, which is the direction that matters (the service may be newer than the client library).
dependencies {
    implementation("dev.rikka.shizuku:api:13.1.5")
    implementation("dev.rikka.shizuku:provider:13.1.5")
    // aidl carries moe.shizuku.server.IShizukuService, whose newProcess(String[], String[], String) is the
    // ONLY way to run a command as the shell user -- the Shizuku class itself has no newProcess (measured by
    // javap against the real 13.1.5 artifacts, after an earlier guess of mine turned out to be wrong).
    implementation("dev.rikka.shizuku:aidl:13.1.5")
    implementation("dev.rikka.shizuku:shared:13.1.5")
}

// ---------------------------------------------------------------------------------------------------------
// Sync the canonical runtime into the APK sources.
//   runtime/arm64-v8a/node      -> app/src/main/jniLibs/arm64-v8a/libnode.so     (exec'able, gets extracted)
//   runtime/arm64-v8a/*.so      -> app/src/main/assets/runtime/<name>            (copied to the private dir)
// The runtime is itself rebuildable (make-runtime.mjs) and prefix-patched (patch-prefix.mjs), so this task
// only COPIES; it never mutates the runtime. Missing runtime = a loud failure, not a silent one.
val runtimeDir = file("../../runtime/arm64-v8a")
val jniTarget = layout.projectDirectory.dir("src/main/jniLibs/arm64-v8a").asFile
val assetsTarget = layout.projectDirectory.dir("src/main/assets/runtime").asFile

val syncRuntime by tasks.registering {
    description = "Copy the canonical arm64-v8a runtime into jniLibs (node) and assets (libraries)."
    doFirst {
        if (!runtimeDir.exists()) {
            throw GradleException("runtime not found at ${runtimeDir}. Run tools/make-runtime.mjs then tools/patch-prefix.mjs first.")
        }
        jniTarget.mkdirs()
        assetsTarget.mkdirs()
        val node = File(runtimeDir, "node")
        if (!node.exists()) throw GradleException("runtime/node missing")
        node.copyTo(File(jniTarget, "libnode.so"), overwrite = true)
        var libs = 0
        runtimeDir.listFiles()?.filter { it.isFile && (it.name.endsWith(".so") || it.name.contains(".so.")) }?.forEach { f ->
            f.copyTo(File(assetsTarget, f.name), overwrite = true)
            libs++
        }
        logger.lifecycle("syncRuntime: libnode.so <- node (${node.length() / 1048576} MB), $libs libraries -> assets")
    }
}

tasks.named("preBuild") { dependsOn(syncRuntime) }
