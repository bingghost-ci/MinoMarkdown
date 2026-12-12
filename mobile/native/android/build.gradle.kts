import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "app.mino.reader.device"
    compileSdk = 36
    defaultConfig { minSdk = 26 }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
}

kotlin { compilerOptions { jvmTarget = JvmTarget.JVM_1_8 } }

// The platform, Tauri's own Android library, and Microsoft's onnxruntime from Maven Central for Mino's own voice
// (T149): libsherpa-onnx-jni.so, built by mobile/prepare-speech.sh against this same version, loads its library.
dependencies {
    implementation(project(":tauri-android"))
    implementation("com.microsoft.onnxruntime:onnxruntime-android:1.28.0")
}
