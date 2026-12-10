package ru.itmo.studentmanager.util;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import ru.itmo.studentmanager.model.Student;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;

public final class StudentHashUtil {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    private StudentHashUtil() {}

    /**
     * Computes the exact canonical SHA-256 rowHash matching realtime-service/src/csv/rowHash.js:
     * SHA-256 of compact UTF-8 JSON array:
     * [isuId, fullName, group, dormitoryNumber, room, accommodationPeriod, isInternational, notes]
     */
    public static String computeRowHash(Student student) {
        String isuId = student.isuId() == null ? "" : student.isuId().trim();
        String fullName = student.fullName() == null ? "" : student.fullName().trim();
        String group = student.studentGroup() == null ? "" : student.studentGroup().trim().toUpperCase(Locale.ROOT);
        Integer dormitoryNumber = student.dormitoryNumber();
        Integer room = student.room();
        String accommodationPeriod = student.accommodationPeriod() == null ? "" : student.accommodationPeriod().toString();
        boolean isInternational = Boolean.TRUE.equals(student.isInternational());
        String notes = student.notes() == null
                ? ""
                : student.notes().replace("\r\n", "\n").replace("\r", "\n").trim();

        List<Object> tuple = Arrays.asList(
                isuId,
                fullName,
                group,
                dormitoryNumber,
                room,
                accommodationPeriod,
                isInternational,
                notes
        );

        try {
            String json = MAPPER.writeValueAsString(tuple);
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(json.getBytes(StandardCharsets.UTF_8));
            return HexFormat.of().formatHex(digest);
        } catch (JsonProcessingException | NoSuchAlgorithmException e) {
            throw new IllegalStateException("Failed to compute canonical student rowHash", e);
        }
    }
}