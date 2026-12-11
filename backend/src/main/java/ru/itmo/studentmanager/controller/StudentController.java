package ru.itmo.studentmanager.controller;

import jakarta.validation.Valid;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import ru.itmo.studentmanager.dto.StudentRequestDto;
import ru.itmo.studentmanager.dto.StudentResponseDto;
import ru.itmo.studentmanager.dto.StudentUpdateDto;
import ru.itmo.studentmanager.service.StudentService;

import java.util.HashMap;
import java.util.List;
import java.util.Map;

@RestController
@RequestMapping("/api/students")
@CrossOrigin(origins = "*")
public class StudentController {

    private static final Logger log = LoggerFactory.getLogger(StudentController.class);

    private final StudentService service;

    public StudentController(StudentService service) {
        this.service = service;
    }

    @GetMapping
    public ResponseEntity<List<StudentResponseDto>> getStudents(@RequestParam Map<String, String> params) {
        return listWithTotal(params);
    }

    @PostMapping("/search")
    public ResponseEntity<List<StudentResponseDto>> queryStudents(@RequestBody(required = false) Map<String, Object> filters) {
        Map<String, String> stringFilters = new HashMap<>();
        if (filters != null) {
            filters.forEach((k, v) -> stringFilters.put(k, v != null ? v.toString() : null));
        }
        return listWithTotal(stringFilters);
    }

    private ResponseEntity<List<StudentResponseDto>> listWithTotal(Map<String, String> filters) {
        return ResponseEntity.ok()
                .header("X-Total-Count", String.valueOf(service.countStudents(filters)))
                .body(service.getFilteredStudents(filters));
    }

    @GetMapping("/{isuId}")
    public StudentResponseDto getStudent(@PathVariable String isuId) {
        return service.getStudentByIsu(isuId);
    }

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    public StudentResponseDto createStudent(
            @RequestHeader(value = "X-Correlation-Id", required = false) String correlationId,
            @Valid @RequestBody StudentRequestDto dto
    ) {
        if (correlationId != null && !correlationId.isBlank()) {
            log.info("POST /api/students ({}) [correlationId={}]", dto.isuId(), correlationId);
        }
        return service.createStudent(dto);
    }

    @PatchMapping("/{isuId}")
    public StudentResponseDto patchStudent(
            @PathVariable String isuId,
            @RequestHeader(value = "If-Match", required = false) String ifMatch,
            @RequestHeader(value = "X-Correlation-Id", required = false) String correlationId,
            @Valid @RequestBody StudentUpdateDto dto
    ) {
        if (correlationId != null && !correlationId.isBlank()) {
            log.info("PATCH /api/students/{} [correlationId={}]", isuId, correlationId);
        }
        return service.updateStudent(isuId, dto, ifMatch);
    }

    @PutMapping("/{isuId}")
    public StudentResponseDto putStudent(
            @PathVariable String isuId,
            @RequestHeader(value = "If-Match", required = false) String ifMatch,
            @RequestHeader(value = "X-Correlation-Id", required = false) String correlationId,
            @Valid @RequestBody StudentUpdateDto dto
    ) {
        if (correlationId != null && !correlationId.isBlank()) {
            log.info("PUT /api/students/{} [correlationId={}]", isuId, correlationId);
        }
        return service.updateStudent(isuId, dto, ifMatch);
    }

    @DeleteMapping("/{isuId}")
    public ResponseEntity<Void> deleteStudent(
            @PathVariable String isuId,
            @RequestHeader(value = "X-Correlation-Id", required = false) String correlationId
    ) {
        if (correlationId != null && !correlationId.isBlank()) {
            log.info("DELETE /api/students/{} [correlationId={}]", isuId, correlationId);
        }
        service.deleteStudent(isuId);
        return ResponseEntity.noContent().build();
    }
}