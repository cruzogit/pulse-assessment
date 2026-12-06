package com.pulse.app.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.util.concurrent.TimeUnit

/** Thin HTTP client for the Pulse backend. It only sends requests and parses the server's answers. */
class ApiClient(
    var baseUrl: String,
    private val http: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(8, TimeUnit.SECONDS)
        .readTimeout(10, TimeUnit.SECONDS)
        .build(),
) {
    var token: String? = null

    private val json = Json { ignoreUnknownKeys = true }
    private val jsonType = "application/json".toMediaType()

    private suspend fun execute(method: String, path: String, body: String? = null): String =
        withContext(Dispatchers.IO) {
            val url = baseUrl.trim().trimEnd('/') + path
            val builder = try {
                Request.Builder().url(url)
            } catch (e: IllegalArgumentException) {
                throw ApiException(0, "bad_url", "Invalid server URL: $baseUrl")
            }
            token?.let { builder.header("Authorization", "Bearer $it") }
            // Always send a JSON body on POST so empty-body requests are still well-formed.
            if (method == "POST") builder.post((body ?: "{}").toRequestBody(jsonType)) else builder.get()

            try {
                http.newCall(builder.build()).execute().use { res ->
                    val text = res.body?.string().orEmpty()
                    if (!res.isSuccessful) {
                        val err = runCatching { json.decodeFromString<ApiErrorBody>(text) }.getOrNull()
                        throw ApiException(
                            res.code,
                            err?.error ?: "error",
                            err?.message ?: err?.error ?: "Request failed (${res.code})",
                        )
                    }
                    text
                }
            } catch (e: IOException) {
                throw ApiException(0, "network", "Cannot reach the server at $baseUrl")
            }
        }

    private fun obj(build: kotlinx.serialization.json.JsonObjectBuilder.() -> Unit): String =
        buildJsonObject(build).toString()

    suspend fun requestOtp(phone: String): OtpResponse =
        json.decodeFromString(execute("POST", "/auth/otp/request", obj { put("phone", phone) }))

    suspend fun verifyOtp(phone: String, code: String) {
        val res: VerifyResponse =
            json.decodeFromString(execute("POST", "/auth/otp/verify", obj { put("phone", phone); put("code", code) }))
        token = res.token
    }

    suspend fun wallet(): Wallet = json.decodeFromString(execute("GET", "/wallet"))

    suspend fun topUp(amount: Int): TopUpResponse =
        json.decodeFromString(execute("POST", "/wallet/topups", obj { put("amount", amount) }))

    suspend fun listeners(): List<Listener> =
        json.decodeFromString<ListenersResponse>(execute("GET", "/listeners")).listeners

    suspend fun startCall(listenerId: Long): CallView =
        json.decodeFromString(execute("POST", "/calls", obj { put("listener_id", listenerId) }))

    suspend fun getCall(id: Long): CallView = json.decodeFromString(execute("GET", "/calls/$id"))

    suspend fun heartbeat(id: Long): CallView = json.decodeFromString(execute("POST", "/calls/$id/heartbeat"))

    suspend fun endCall(id: Long): CallView = json.decodeFromString(execute("POST", "/calls/$id/end"))
}
