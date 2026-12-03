import argparse
import json
import os
import posixpath
import re
import shlex
import subprocess
import sys
import time
import webbrowser
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, build_opener


ROOT = Path(__file__).resolve().parent
PROJECT_NAME = re.compile(r"[a-z0-9][a-z0-9_-]*")
PANEL_URL = "http://127.0.0.1:8787/"
HEALTH_URL = PANEL_URL + "healthz"
PAUSE_PROBE = """
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const path = resolve(process.env.DOGGIN_DATA_DIR?.trim() || 'data', 'doggin.sqlite');
let paused = false;
if (existsSync(path)) {
    const db = new DatabaseSync(path, { readOnly: true, timeout: 2500 });
    try {
        const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dispatch'").get();
        paused = !!table && db.prepare("SELECT paused FROM dispatch WHERE id = 1").get()?.paused === 1;
    } finally {
        db.close();
    }
}
console.log(paused ? 'paused' : 'ready');
"""


class SetupError(Exception):
    pass


def run(args, capture=False):
    result = subprocess.run(
        args, cwd=ROOT, check=True, text=True, encoding="utf-8", errors="replace",
        stdout=subprocess.PIPE if capture else None,
    )
    return result.stdout.strip() if capture else ""


def local_docker():
    host = os.environ.get("DOCKER_HOST")
    context = os.environ.get("DOCKER_CONTEXT")
    if host and not context:
        docker = ["docker", "--host", host]
    else:
        context = context or run(["docker", "context", "show"], capture=True)
        host = run(
            ["docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}", context],
            capture=True,
        )
        docker = ["docker", "--context", context]

    endpoint = urlsplit(host)
    is_loopback = endpoint.scheme == "tcp" and endpoint.hostname in ("localhost", "127.0.0.1", "::1")
    if endpoint.scheme not in ("unix", "npipe") and not is_loopback:
        raise SetupError("Selecione o contexto Docker local do Latitude antes de conectar.")
    return docker


def production_projects(docker):
    names = run(
        docker + ["volume", "ls", "--filter", "label=com.docker.compose.volume=doggin-data",
                  "--format", "{{.Name}}"],
        capture=True,
    ).splitlines()
    projects = {}
    for name in names:
        project = run(
            docker + ["volume", "inspect", "--format", '{{index .Labels "com.docker.compose.project"}}', name],
            capture=True,
        )
        if not PROJECT_NAME.fullmatch(project) or project in projects:
            raise SetupError("Encontrei uma configuração de volume Doggin ambígua. Confira os volumes antes de iniciar.")
        projects[project] = name
    return projects


def choose_project(projects, requested):
    if requested and not PROJECT_NAME.fullmatch(requested):
        raise SetupError("Informe o nome do projeto Compose com letras minúsculas, números, hífen ou sublinhado.")
    if requested and (not projects or requested in projects):
        return requested
    if not requested and len(projects) == 1:
        return next(iter(projects))
    if projects:
        raise SetupError("Escolha o projeto existente com --projeto. Projetos encontrados: " + ", ".join(sorted(projects)))
    return None


def wait_for_api():
    request = build_opener(ProxyHandler({}))
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        try:
            with request.open(HEALTH_URL, timeout=1) as response:
                health = json.load(response)
                if isinstance(health, dict) and health.get("ok") is True:
                    return
        except (OSError, ValueError):
            pass
        time.sleep(0.5)
    raise SetupError("A API não respondeu em 127.0.0.1:8787. Confira os logs do serviço api e a porta 8787.")


def show_panel(compose, open_browser):
    setup_command = compose + ["exec", "-T", "api", "node", "server.mjs", "--password-setup-link"]
    format_command = subprocess.list2cmdline if os.name == "nt" else shlex.join
    print("Painel do Doggin: " + PANEL_URL, flush=True)
    print("Para definir a senha, execute este comando na mesma pasta e abra o link de uso único no navegador.", flush=True)
    print(format_command(setup_command), flush=True)
    desktop = os.name == "nt" or sys.platform == "darwin" or os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")
    if open_browser and desktop:
        try:
            webbrowser.open(PANEL_URL)
        except webbrowser.Error:
            pass


def prepare(project, follow_logs):
    if not all((ROOT / name).is_file() for name in ("compose.yaml", "compose.server.yaml", "../doggin-api/Dockerfile")):
        raise SetupError("Deixe as pastas doggin-bot e doggin-api lado a lado.")

    docker = local_docker()
    run(docker + ["info", "--format", "{{.ServerVersion}}"], capture=True)
    projects = production_projects(docker)
    chosen = choose_project(projects, project)
    compose = docker + ["compose", "-f", "compose.yaml", "-f", "compose.server.yaml"]
    if chosen:
        compose += ["--project-name", chosen]

    settings = json.loads(run(compose + ["config", "--format", "json"], capture=True))
    environment = settings["services"]["bot"].get("environment", {})
    data_dir = (environment.get("DOGGIN_DATA_DIR") or "data").strip() or "data"
    container_path = posixpath.normpath(posixpath.join("/app", data_dir))
    if container_path != "/app/data" and not container_path.startswith("/app/data/"):
        raise SetupError("A configuração DOGGIN_DATA_DIR precisa ficar dentro do volume /app/data neste Compose.")
    if (ROOT / "data/session/creds.json").is_file() and not projects:
        raise SetupError("Encontrei uma sessão fora do Docker nesta pasta. Identifique a instalação em uso antes de iniciar um novo volume.")
    expected_volume = projects.get(settings["name"])
    if expected_volume and settings["volumes"]["doggin-data"]["name"] != expected_volume:
        raise SetupError("O Compose está apontando para um volume diferente da sessão encontrada. Confira a configuração do projeto.")

    print("Projeto Docker: " + settings["name"], flush=True)
    run(compose + ["build", "bot"])
    status = run(
        compose + ["run", "--rm", "--no-deps", "-T", "bot", "node", "--input-type=module", "-e", PAUSE_PROBE],
        capture=True,
    )
    if status not in ("ready", "paused"):
        raise SetupError("Não consegui confirmar o estado da fila. Consulte o status administrativo do bot.")

    try:
        run(compose + ["up", "-d", "--build", "api"])
        wait_for_api()
        show_panel(compose, follow_logs)
    except (SetupError, subprocess.CalledProcessError) as error:
        detail = str(error) if isinstance(error, SetupError) else "Falha ao iniciar o serviço api pelo Docker."
        print(detail, file=sys.stderr, flush=True)

    if status == "paused":
        raise SetupError("A fila está pausada no banco. Confira a conta no WhatsApp antes de usar o comando administrativo retomar.")
    run(compose + ["up", "-d", "bot"])
    run(compose + ["ps", "bot", "api"])

    if follow_logs:
        print("\nNo WhatsApp, abra Aparelhos conectados > Conectar um aparelho e escaneie o QR do painel ou do terminal.", flush=True)
        print("Quando aparecer 'Doggin conectado.', Ctrl+C fecha só a visualização dos logs. Os serviços continuam ativos.", flush=True)
        try:
            run(compose + ["logs", "--tail=120", "--follow", "bot"])
        except KeyboardInterrupt:
            print("\nVisualização dos logs encerrada.")


def main():
    parser = argparse.ArgumentParser(description="Prepara o bot e a API do Doggin para o vínculo no Latitude.")
    parser.add_argument("--projeto", help="Nome do projeto Compose existente, se houver mais de um volume Doggin.")
    parser.add_argument("--sem-logs", action="store_true", help="Inicia os serviços e volta ao terminal.")
    args = parser.parse_args()
    try:
        prepare(args.projeto, not args.sem_logs)
    except FileNotFoundError:
        print("Docker não encontrado no terminal do Latitude.", file=sys.stderr)
        return 1
    except subprocess.CalledProcessError as error:
        print(f"Uma etapa do Docker falhou com código {error.returncode}. Confira a mensagem acima.", file=sys.stderr)
        return 1
    except (SetupError, ValueError, KeyError) as error:
        print(str(error), file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130
    return 0


if __name__ == "__main__":
    sys.exit(main())
