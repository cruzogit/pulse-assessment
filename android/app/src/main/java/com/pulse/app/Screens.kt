package com.pulse.app

import android.os.SystemClock
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay

@Composable
fun PulseApp(vm: PulseViewModel) {
    val state by vm.state.collectAsStateWithLifecycleCompat()
    Column(
        Modifier
            .fillMaxSize()
            .statusBarsPadding()
            .padding(24.dp)
            .verticalScroll(rememberScrollState()),
    ) {
        Text("Pulse", fontSize = 34.sp, fontWeight = FontWeight.Bold)
        Spacer(Modifier.height(16.dp))
        when {
            !state.loggedIn -> LoginScreen(state, vm)
            state.call != null -> InCallScreen(state, vm)
            else -> HomeScreen(state, vm)
        }
        state.error?.let {
            Spacer(Modifier.height(12.dp))
            Text(it, color = MaterialTheme.colorScheme.error)
        }
    }
}

@Composable
private fun LoginScreen(state: UiState, vm: PulseViewModel) {
    val otpSent = state.devCode != null
    OutlinedTextField(
        value = state.baseUrl,
        onValueChange = vm::setBaseUrl,
        label = { Text("Server URL") },
        singleLine = true,
        enabled = !otpSent,
        modifier = Modifier.fillMaxWidth(),
    )
    Spacer(Modifier.height(8.dp))
    // The phone is locked once a code is sent: the code belongs to this exact number.
    OutlinedTextField(
        value = state.phone,
        onValueChange = vm::setPhone,
        label = { Text("Phone") },
        singleLine = true,
        enabled = !otpSent,
        keyboardOptions = androidx.compose.foundation.text.KeyboardOptions(keyboardType = KeyboardType.Phone),
        modifier = Modifier.fillMaxWidth(),
    )
    Spacer(Modifier.height(8.dp))
    if (!otpSent) {
        Button(onClick = vm::requestOtp, enabled = !state.busy, modifier = Modifier.fillMaxWidth()) {
            Text("Send OTP")
        }
    } else {
        Text("Mock SMS (dev only): your code is ${state.devCode}", color = Color.Gray)
        Spacer(Modifier.height(8.dp))
        OutlinedTextField(
            value = state.code,
            onValueChange = vm::setCode,
            label = { Text("OTP code") },
            singleLine = true,
            keyboardOptions = androidx.compose.foundation.text.KeyboardOptions(keyboardType = KeyboardType.NumberPassword),
            modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(8.dp))
        Button(
            onClick = vm::verifyOtp,
            enabled = !state.busy && state.code.length == 6,
            modifier = Modifier.fillMaxWidth(),
        ) { Text("Verify & log in") }
        TextButton(onClick = vm::resetLogin, modifier = Modifier.fillMaxWidth()) { Text("Use a different number") }
    }
    if (state.busy) {
        Spacer(Modifier.height(12.dp))
        CircularProgressIndicator()
    }
}

@Composable
private fun HomeScreen(state: UiState, vm: PulseViewModel) {
    state.summary?.let { s ->
        Card(Modifier.fillMaxWidth()) {
            Column(Modifier.padding(16.dp)) {
                Text(endReasonText(s.endReason), fontWeight = FontWeight.Bold)
                Text("Duration ${formatElapsed(s.elapsedSeconds)} · Charged ${rupees(s.chargedTotal)}")
                TextButton(onClick = vm::dismissSummary) { Text("Dismiss") }
            }
        }
        Spacer(Modifier.height(16.dp))
    }

    Text("WALLET BALANCE", fontSize = 12.sp, color = Color.Gray)
    Text(state.balance?.let { rupees(it) } ?: "…", fontSize = 44.sp, fontWeight = FontWeight.Bold)
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        listOf(2, 5, 10).forEach { amount ->
            OutlinedButton(onClick = { vm.topUp(amount) }, enabled = !state.busy) { Text("+ ₹$amount") }
        }
    }

    Spacer(Modifier.height(24.dp))
    Text("LISTENERS · ₹1 PER STARTED MINUTE", fontSize = 12.sp, color = Color.Gray)
    Spacer(Modifier.height(8.dp))
    state.listeners.forEach { l ->
        Card(Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
            Row(
                Modifier.fillMaxWidth().padding(16.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(l.name, fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
                Button(onClick = { vm.startCall(l) }, enabled = !state.busy && l.available) {
                    Text(if (state.busy) "Connecting…" else if (l.available) "Call" else "Busy")
                }
            }
        }
    }
    TextButton(onClick = vm::refresh, enabled = !state.busy) { Text("Refresh") }
}

@Composable
private fun InCallScreen(state: UiState, vm: PulseViewModel) {
    val call = state.call ?: return
    // Hanging up is only possible with the End button.
    BackHandler(enabled = true) {}

    // Smooths the clock between server responses. Display only; never used to bill.
    var tick by remember { mutableLongStateOf(SystemClock.elapsedRealtime()) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(500)
            tick = SystemClock.elapsedRealtime()
        }
    }
    val sinceUpdate = ((tick - state.callReceivedAt) / 1000).coerceAtLeast(0)
    val elapsed = call.elapsedSeconds + sinceUpdate
    val paidLeft = (call.paidSecondsRemaining - sinceUpdate).coerceAtLeast(0)

    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
        Text("IN CALL WITH ASHA", fontSize = 12.sp, color = Color.Gray)
        Text(formatElapsed(elapsed), fontSize = 56.sp, fontWeight = FontWeight.Light)
        Text(rupees(call.balance), fontSize = 44.sp, fontWeight = FontWeight.Bold)
        Text(
            "Balance from server · charged so far ${rupees(call.chargedTotal)} (${call.billedMinutes} min)",
            color = Color.DarkGray,
            textAlign = TextAlign.Center,
        )
        Text("Paid time left in this minute: ${paidLeft}s", color = Color.DarkGray)
        Spacer(Modifier.height(32.dp))
        Button(
            onClick = vm::endCall,
            enabled = !state.busy,
            colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFC62828)),
            modifier = Modifier.fillMaxWidth(0.7f),
        ) { Text(if (state.busy) "Ending…" else "End call") }
    }
}
