package com.pulse.app

/** 75 seconds -> "01:15". Display only. */
fun formatElapsed(totalSeconds: Long): String {
    val s = totalSeconds.coerceAtLeast(0)
    return "%02d:%02d".format(s / 60, s % 60)
}

fun rupees(amount: Long): String = "₹$amount"

fun endReasonText(reason: String?): String = when (reason) {
    "user_ended" -> "You hung up"
    "balance_exhausted" -> "Call ended: balance reached zero"
    else -> "Call ended"
}
