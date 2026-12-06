package com.pulse.app.data

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/**
 * Everything here is data returned BY THE SERVER. The app never computes a charge:
 * balances, elapsed time and paid time all come from these fields.
 */
@Serializable
data class OtpResponse(
    @SerialName("expires_in_seconds") val expiresInSeconds: Int = 300,
    @SerialName("dev_code") val devCode: String? = null,
)

@Serializable
data class VerifyResponse(val token: String)

@Serializable
data class Wallet(
    val balance: Long,
    @SerialName("active_call_id") val activeCallId: Long? = null,
)

@Serializable
data class TopUpResponse(val balance: Long)

@Serializable
data class Listener(val id: Long, val name: String, val available: Boolean)

@Serializable
data class ListenersResponse(val listeners: List<Listener>)

@Serializable
data class CallView(
    val id: Long,
    @SerialName("listener_id") val listenerId: Long,
    val status: String,
    @SerialName("end_reason") val endReason: String? = null,
    @SerialName("elapsed_seconds") val elapsedSeconds: Long,
    @SerialName("billed_minutes") val billedMinutes: Int,
    @SerialName("charged_total") val chargedTotal: Long,
    val balance: Long,
    @SerialName("paid_seconds_remaining") val paidSecondsRemaining: Long,
) {
    val isActive: Boolean get() = status == "active"
}

@Serializable
data class ApiErrorBody(val error: String? = null, val message: String? = null)

class ApiException(val status: Int, val code: String, override val message: String) : Exception(message)
