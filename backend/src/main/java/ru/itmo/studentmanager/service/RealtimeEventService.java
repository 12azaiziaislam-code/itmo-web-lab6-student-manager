package ru.itmo.studentmanager.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import ru.itmo.studentmanager.repository.OutboxRepository;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;

@Service
public class RealtimeEventService {

    private static final Logger log = LoggerFactory.getLogger(RealtimeEventService.class);

    private final String realtimeUrl;
    private final String internalSecret;
    private final ObjectMapper objectMapper;
    private final HttpClient httpClient;
    private final OutboxRepository outboxRepository;

    public RealtimeEventService(
            @Value("${realtime.url:http://realtime:4000}") String realtimeUrl,
            @Value("${realtime.internal-secret:8b4c9e2f1a7d3065c8e1f4a92b6d037e}") String internalSecret,
            ObjectMapper objectMapper,
            OutboxRepository outboxRepository
    ) {
        this.realtimeUrl = realtimeUrl.endsWith("/") ? realtimeUrl.substring(0, realtimeUrl.length() - 1) : realtimeUrl;
        this.internalSecret = internalSecret;
        this.objectMapper = objectMapper;
        this.outboxRepository = outboxRepository;
        this.httpClient = HttpClient.newBuilder()
                .version(HttpClient.Version.HTTP_1_1)
                .connectTimeout(Duration.ofSeconds(3))
                .build();
    }

    // this method now not sending to event derectly but will save in database
    public void sendStudentEvent(String action, String isuId, String fullName, String details) {
        Authentication auth = SecurityContextHolder.getContext().getAuthentication();
        String actor = (auth != null && auth.isAuthenticated() && auth.getName() != null)
                ? auth.getName()
                : "system";

        String eventId = UUID.randomUUID().toString();
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("eventId", eventId);
        payload.put("timestamp", Instant.now().toString());
        payload.put("action", action);
        payload.put("actor", actor);
        payload.put("isuId", isuId);
        payload.put("fullName", fullName != null ? fullName : "");
        payload.put("details", details != null ? details : "");

        try {
            String jsonBody = objectMapper.writeValueAsString(payload);
            outboxRepository.saveEvent(eventId, jsonBody); // seving in Outbox-  
        } catch (Exception e) {
            log.warn("Failed to serialize realtime event: {}", e.getMessage());
        }
    }

    // check database every 3 second and send to node js
    @Scheduled(fixedDelay = 3000)
    public void processOutboxEvents() {
        var pendingEvents = outboxRepository.getPendingEvents();
        if (pendingEvents.isEmpty()) return;

        URI uri = URI.create(realtimeUrl + "/internal/events");

        for (var event : pendingEvents) {
            try {
                HttpRequest request = HttpRequest.newBuilder()
                        .uri(uri)
                        .timeout(Duration.ofSeconds(3))
                        .header("Content-Type", "application/json")
                        .header("X-Internal-Secret", internalSecret)
                        .POST(HttpRequest.BodyPublishers.ofString(event.payload()))
                        .build();

                HttpResponse<String> response = httpClient.send(request, HttpResponse.BodyHandlers.ofString());
                
                // if Node.js successfully receive (HTTP 200), than will be delete from database
                if (response.statusCode() >= 200 && response.statusCode() < 300) {
                    outboxRepository.deleteEvent(event.id());
                } else {
                    log.warn("Node.js returned HTTP {}. Will retry later.", response.statusCode());
                }
            } catch (Exception e) {
                // when Node.js paused here come Exception, event will stayed in database.
                log.warn("Could not reach Node.js (Paused/Down). Will retry later.");
                break; // if one failed others also try simultenously.
            }
        }
    }
}