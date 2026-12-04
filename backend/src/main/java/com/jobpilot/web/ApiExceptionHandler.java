package com.jobpilot.web;

import com.jobpilot.service.NotFoundException;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;

import java.time.Instant;
import java.util.Map;

@RestControllerAdvice
public class ApiExceptionHandler {

    @ExceptionHandler(NotFoundException.class)
    public ResponseEntity<Map<String, Object>> notFound(NotFoundException ex) {
        return build(HttpStatus.NOT_FOUND, ex.getMessage());
    }

    @ExceptionHandler(IllegalArgumentException.class)
    public ResponseEntity<Map<String, Object>> badRequest(IllegalArgumentException ex) {
        return build(HttpStatus.BAD_REQUEST, ex.getMessage());
    }

    /** A repeat of an email already sent — the page asks before sending it again. */
    @ExceptionHandler(com.jobpilot.service.mail.RepeatSendException.class)
    public ResponseEntity<Map<String, Object>> repeat(com.jobpilot.service.mail.RepeatSendException ex) {
        Map<String, Object> body = new java.util.LinkedHashMap<>();
        body.put("error", HttpStatus.CONFLICT.getReasonPhrase());
        body.put("code", com.jobpilot.service.mail.RepeatSendException.CODE);
        body.put("message", ex.getMessage());
        body.put("recipient", ex.recipient());
        body.put("company", ex.company() == null ? "" : ex.company());
        body.put("sentAt", ex.sentAt() == null ? "" : ex.sentAt().toString());
        body.put("time", Instant.now().toString());
        return ResponseEntity.status(HttpStatus.CONFLICT).body(body);
    }

    @ExceptionHandler(IllegalStateException.class)
    public ResponseEntity<Map<String, Object>> conflict(IllegalStateException ex) {
        return build(HttpStatus.CONFLICT, ex.getMessage());
    }

    /** 429 with Retry-After, so a client can back off instead of hammering harder. */
    @ExceptionHandler(com.jobpilot.security.LoginThrottle.TooManyAttempts.class)
    public ResponseEntity<Map<String, Object>> tooMany(
            com.jobpilot.security.LoginThrottle.TooManyAttempts ex) {
        return ResponseEntity.status(HttpStatus.TOO_MANY_REQUESTS)
                .header("Retry-After", String.valueOf(ex.retryAfterSeconds()))
                .body(Map.of("error", ex.getMessage(), "status", 429));
    }

    @ExceptionHandler(SecurityException.class)
    public ResponseEntity<Map<String, Object>> forbidden(SecurityException ex) {
        return build(HttpStatus.UNAUTHORIZED, ex.getMessage());
    }

    /** Concurrent first-time row creation (e.g. two setup requests racing) — safe to retry. */
    @ExceptionHandler(org.springframework.dao.DataIntegrityViolationException.class)
    public ResponseEntity<Map<String, Object>> conflict(org.springframework.dao.DataIntegrityViolationException ex) {
        return build(HttpStatus.CONFLICT, "A concurrent update collided — please retry.");
    }

    @ExceptionHandler(MethodArgumentNotValidException.class)
    public ResponseEntity<Map<String, Object>> validation(MethodArgumentNotValidException ex) {
        String msg = ex.getBindingResult().getFieldErrors().stream()
                .map(e -> e.getField() + ": " + e.getDefaultMessage())
                .reduce((a, b) -> a + "; " + b).orElse("validation error");
        return build(HttpStatus.BAD_REQUEST, msg);
    }

    private ResponseEntity<Map<String, Object>> build(HttpStatus status, String message) {
        return ResponseEntity.status(status).body(Map.of(
                "error", status.getReasonPhrase(),
                "message", message == null ? "" : message,
                "time", Instant.now().toString()));
    }
}
