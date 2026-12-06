package com.pulse.app

import android.app.Application
import android.content.Context
import android.os.SystemClock
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.pulse.app.data.ApiClient
import com.pulse.app.data.ApiException
import com.pulse.app.data.CallView
import com.pulse.app.data.Listener
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

const val HEARTBEAT_INTERVAL_MS = 15_000L
const val POLL_INTERVAL_MS = 2_000L

data class UiState(
    val baseUrl: String,
    val phone: String = "+910000000001",
    val code: String = "",
    /** Non-null once an OTP has been requested for [phone]. The phone field is locked from then on. */
    val devCode: String? = null,
    val loggedIn: Boolean = false,
    val balance: Long? = null,
    val listeners: List<Listener> = emptyList(),
    /** The live call, exactly as last reported by the server. */
    val call: CallView? = null,
    /** SystemClock.elapsedRealtime() when [call] was received; used only to smooth the on-screen timer. */
    val callReceivedAt: Long = 0,
    val summary: CallView? = null,
    val busy: Boolean = false,
    val error: String? = null,
)

class PulseViewModel(app: Application) : AndroidViewModel(app) {
    private val prefs = app.getSharedPreferences("pulse", Context.MODE_PRIVATE)
    private val api = ApiClient(prefs.getString("base_url", null) ?: BuildConfig.DEFAULT_API_URL)

    private val _state = MutableStateFlow(UiState(baseUrl = api.baseUrl))
    val state: StateFlow<UiState> = _state.asStateFlow()

    private var heartbeatJob: Job? = null
    private var pollJob: Job? = null

    // ---------------------------------------------------------------- input

    fun setBaseUrl(url: String) {
        api.baseUrl = url
        prefs.edit().putString("base_url", url).apply()
        _state.update { it.copy(baseUrl = url) }
    }

    fun setPhone(v: String) = _state.update { if (it.devCode == null) it.copy(phone = v) else it }
    fun setCode(v: String) = _state.update { it.copy(code = v.filter(Char::isDigit).take(6)) }
    fun dismissSummary() = _state.update { it.copy(summary = null) }
    fun resetLogin() = _state.update { it.copy(devCode = null, code = "", error = null) }

    // ---------------------------------------------------------------- actions

    /** Runs [block] unless another action is in flight: ignores double taps. */
    private fun action(block: suspend () -> Unit) {
        if (_state.value.busy) return
        _state.update { it.copy(busy = true, error = null) }
        viewModelScope.launch {
            try {
                block()
            } catch (e: ApiException) {
                _state.update { it.copy(error = e.message) }
            } finally {
                _state.update { it.copy(busy = false) }
            }
        }
    }

    fun requestOtp() = action {
        val res = api.requestOtp(_state.value.phone.trim())
        _state.update { it.copy(devCode = res.devCode ?: "(sent)", code = "") }
    }

    fun verifyOtp() = action {
        api.verifyOtp(_state.value.phone.trim(), _state.value.code)
        _state.update { it.copy(loggedIn = true, code = "") }
        loadHome()
    }

    fun refresh() = action { loadHome() }

    private suspend fun loadHome() {
        val wallet = api.wallet()
        val listeners = api.listeners()
        _state.update { it.copy(balance = wallet.balance, listeners = listeners) }
        // Resume a call that is still running on the server (for example after the app was reopened).
        wallet.activeCallId?.let { applyCall(api.getCall(it)) }
    }

    fun topUp(amount: Int) = action {
        val res = api.topUp(amount)
        _state.update { it.copy(balance = res.balance) }
    }

    /** Safe against a double tap: [action] drops a second tap, and the server is idempotent as well. */
    fun startCall(listener: Listener) = action {
        applyCall(api.startCall(listener.id))
    }

    fun endCall() {
        val call = _state.value.call ?: return
        action { applyCall(api.endCall(call.id)) }
    }

    // ---------------------------------------------------------------- call lifecycle

    /** Show what the server says about the call; start or stop the heartbeat and poll loops. */
    private fun applyCall(view: CallView) {
        if (view.isActive) {
            val wasLive = _state.value.call?.id == view.id
            _state.update { it.copy(call = view, callReceivedAt = SystemClock.elapsedRealtime(), balance = view.balance) }
            if (!wasLive) startLoops(view.id)
        } else {
            stopLoops()
            _state.update { it.copy(call = null, summary = view, balance = view.balance) }
            viewModelScope.launch { runCatching { api.listeners() }.onSuccess { l -> _state.update { it.copy(listeners = l) } } }
        }
    }

    private fun startLoops(callId: Long) {
        stopLoops()
        // Heartbeat about every 15 seconds while connected, as the brief specifies.
        heartbeatJob = viewModelScope.launch {
            while (true) {
                delay(HEARTBEAT_INTERVAL_MS)
                try {
                    applyCall(api.heartbeat(callId))
                } catch (e: ApiException) {
                    _state.update { it.copy(error = e.message) }
                }
            }
        }
        // Poll so the screen follows the server, including when the server ends the call at zero.
        pollJob = viewModelScope.launch {
            while (true) {
                delay(POLL_INTERVAL_MS)
                try {
                    applyCall(api.getCall(callId))
                } catch (_: ApiException) {
                    // transient network error: keep the last server state and try again
                }
            }
        }
    }

    private fun stopLoops() {
        heartbeatJob?.cancel()
        pollJob?.cancel()
        heartbeatJob = null
        pollJob = null
    }

    override fun onCleared() {
        stopLoops()
    }
}
