package ru.itmo.studentmanager.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.stereotype.Service;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;

@Service
public class RealtimeEventService {

    private static final Logger log = LoggerFactory.getLogger(RealtimeEventService.class);

    private final String realtimeUrl;
    private final String internalSecret;
    private final ObjectMapper objectMapper;
    private final HttpClient httpClient;

    public RealtimeEventService(
            @Value("${realtime.url:http://realtime:4000}") String realtimeUrl,
            @Value("${realtime.internal-secret:8b4c9e2f1a7d3065c8e1f4a92b6d037e}") String internalSecret,
            ObjectMapper objectMapper
    ) {
        this.realtimeUrl = realtimeUrl.endsWith("/") ? realtimeUrl.substring(0, realtimeUrl.length() - 1) : realtimeUrl;
        this.internalSecret = internalSecret;
        this.objectMapper = objectMapper;
        this.httpClient = HttpClient.newBuilder()
                .version(HttpClient.Version.HTTP_1_1)
                .connectTimeout(Duration.ofSeconds(3))
                .build();
    }

    public void sendStudentEvent(String action, String isuId, String fullName, String details) {
        Authentication auth = SecurityContextHolder.getContext().getAuthentication();
        String actor = (auth != null && auth.isAuthenticated() && auth.getName() != null)
                ? auth.getName()
                : "system";

        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("eventId", UUID.randomUUID().toString());
        payload.put("timestamp", Instant.now().toString());
        payload.put("action", action);
        payload.put("actor", actor);
        payload.put("isuId", isuId);
        payload.put("fullName", fullName != null ? fullName : "");
        payload.put("details", details != null ? details : "");

        String jsonBody;
        try {
            jsonBody = objectMapper.writeValueAsString(payload);
        } catch (Exception e) {
            log.warn("Failed to serialize realtime event: {}", e.getMessage());
            return;
        }

        CompletableFuture.runAsync(() -> deliverWithRetry(jsonBody));
    }

    private void deliverWithRetry(String jsonBody) {
        long[] delays = {500L, 1000L};
        URI uri = URI.create(realtimeUrl + "/internal/events");

        for (int attempt = 1; attempt <= 3; attempt++) {
            try {
                HttpRequest request = HttpRequest.newBuilder()
                        .uri(uri)
                        .timeout(Duration.ofSeconds(5))
                        .header("Content-Type", "application/json")
                        .header("X-Internal-Secret", internalSecret)
                        .POST(HttpRequest.BodyPublishers.ofString(jsonBody))
                        .build();

                HttpResponse<String> response = httpClient.send(request, HttpResponse.BodyHandlers.ofString());
                if (response.statusCode() >= 200 && response.statusCode() < 300) {
                    return;
                }
                log.warn("Realtime event delivery attempt {} failed with HTTP {}", attempt, response.statusCode());
            } catch (Exception e) {
                log.warn("Realtime event delivery attempt {} error: {}", attempt, e.getMessage());
            }

            if (attempt <= delays.length) {
                try {
                    Thread.sleep(delays[attempt - 1]);
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    return;
                }
            }
        }
    }
}
