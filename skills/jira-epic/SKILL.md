---
name: jira-epic
description: |-
  Crea y organiza Epics en Jira con su jerarquía de historias, tareas y subtareas.
  Usa el MCP local jira-mcp: Epic primero, luego hijos con parent. Pide
  confirmación (Sí/No) antes de escribir en Jira y entrega las keys creadas.
  Activa cuando el usuario pide agregar un Epic, planificar una épica o colgar
  trabajo de un Epic existente.
---

# jira-epic — Crear y organizar Epics

Servidor MCP: `jira-mcp` (local, stdio). Los tools escriben en Jira Cloud con la
API REST v3; las descripciones se escriben en **Markdown** y el servidor las
convierte a ADF.

## Regla de oro

1. **Nunca** escribas en Jira sin confirmación explícita del usuario.
2. Muestra un resumen compacto y pregunta con `question`:
   **"¿Creo este Epic en Jira?"** → botones únicos **Sí** y **No**.
3. Si la respuesta no es Sí, no llames a tools de escritura. Ajusta y vuelve a mostrar.
4. Si el usuario solo pide preview, usa `dryRun: true` (no escribe en Jira).
5. No inventes proyectos, labels ni prioridades: si faltan datos usa los del
   historial o pregunta una sola vez en una ronda.

## Flujo

### 1. Reunir el mínimo

- **Proyecto** (projectKey, ej. `PROJ`). Si no lo sabes, `list_projects` o pregunta.
- **Resumen** del Epic (título corto y accionable).
- **Descripción**: objetivo, alcance y referencias/evidencia si existen.
- **Labels / prioridad / responsable** (opcionales, solo si aplican).
- **Hijos** (opcional): historias/tareas y, por cada una, sus subtareas.

Si el usuario solo dice "agrega un Epic" con contexto de conversación suficiente,
propón el contenido desde el historial; no re-preguntes lo ya dicho.

### 2. Verificar contexto de Jira (solo lectura)

- Reutiliza `projectKey` y metadatos de la sesión; no repitas llamadas.
- Si necesitas confirmar tipos o que `Epic` exista en el proyecto:
  `get_project_metadata { projectKey }` (1 vez por proyecto).
- Si el Epic cuelga de un padre existente o vas a añadir hijos a un Epic ya
  creado, consulta `get_issue_hierarchy { issueKey }` cuando aporte claridad.

### 3. Preview compacto + confirmación única

Muestra:

```markdown
## Epic propuesto — {projectKey}
**Título:** {summary}
**Labels:** {labels o "ninguna"}  **Prioridad:** {priority o "la del proyecto"}
**Descripción:** {1-2 líneas del objetivo}

| # | Tipo sugerido | Título |
|---|---------------|--------|
| 1 | Story | {título} |
| 1.1 | Subtask | {título} |

Total: 1 Epic + {N} hijos.
```

Pregunta con `question`: **"¿Creo este Epic en Jira?"** → **Sí** / **No**.

### 4. Crear (solo con Sí)

**Opción A — todo de una vez (árbol):**

```json
{
  "projectKey": "PROJ",
  "summary": "Título del Epic",
  "description": "## Objetivo\n\n...\n\n## Alcance\n\n* ...\n\n## Referencias\n\n* ...",
  "labels": ["frontend", "backend"],
  "priority": "Medium",
  "children": [
    {
      "summary": "Historia o tarea hija",
      "issueType": "Story",
      "description": "Como ... quiero ... para ...",
      "labels": ["frontend"],
      "children": [
        { "summary": "Subtarea", "issueType": "Subtask", "description": "Qué hacer y cómo verificarlo" }
      ]
    }
  ]
}
```

Llama a `create_epic` con ese objeto. Crea el Epic primero y después cada hijo
con `parent` apuntando a su padre real; nunca en paralelo.

**Opción B — por pasos:**

1. `create_epic { projectKey, summary, description, labels?, priority? }` → guarda `key`.
2. Hijos: `create_issue { projectKey, issueType: "Story", parentKey: "<EPIC-KEY>", summary, description }`.
3. Subtareas: `create_issue { projectKey, parentKey: "<STORY-KEY>", summary, description }`
   (si omites `issueType`, el servidor infiere `Subtask` bajo una historia/tarea).
4. Varios hijos existentes: `add_issues_to_epic { epicKey, issueKeys: [...] }`.

Notas:
- Bajo un Epic, el tipo por defecto sin `issueType` es `Story` (o `Task` si el
  proyecto no tiene Story). Bajo Story/Task/Bug es el subtask del proyecto.
- Si el proyecto usa el modelo clásico con **Epic Link** en lugar de `parent`,
  pasa `customFields: { "customfield_XXXXX": "<EPIC-KEY>" }` al crear/actualizar
  el hijo. No adivines el ID: confírmalo con el usuario o la UI de Jira.
- Máximo recomendado: 25 hijos directos y 100 nodos por árbol.

### 5. Verificar y reportar

- Tras crear, si hace falta verificación usa `get_issue_hierarchy { issueKey: "<EPIC-KEY>" }`
  (una vez; no repitas si no aporta).
- Responde con:
  - `{KEY} — {summary}` del Epic y URL `https://{site}/browse/{KEY}` si conoces el sitio.
  - Tabla de hijos creados (tipo, key, título, padre).
  - Si algo falló a mitad de camino, indica las keys ya creadas y el error exacto;
    no reintentes a ciegas para no duplicar.

## Edición y mantenimiento

- Cambiar título/descripción/labels/prioridad de un Epic o hijo: `update_issue`
  (descripción en Markdown reemplaza la actual; confirma antes).
- Mover una historia/tarea a otro Epic: `update_issue { issueKey, parentKey: "<EPIC-KEY>" }`.
- Agregar subtarea a una historia existente: `create_subtask { parentKey: "<STORY-KEY>", summary, ... }`.
- Transiciones de estado: `transition_issue` (solo con confirmación).
- No borres issues: el servidor no expone borrado.

## Plantilla de descripción de Epic

```markdown
## Objetivo

{Qué se logra y para quién.}

## Alcance

* {Incluye ...}
* {Incluye ...}

## Referencias

* {Repo, documento, enlace o "sin referencias aún".}
```

## Checklist antes de escribir

- [ ] `projectKey` correcto y existe el tipo `Epic` (o el tipo de épica del proyecto).
- [ ] Hay resumen y, si aplica, descripción con objetivo/alcance.
- [ ] Se mostró el preview y el usuario eligió **Sí**.
- [ ] Se respeta el scope: no crear hijos ni cambios extra no pedidos.
- [ ] No se imprimen tokens ni variables de entorno.
