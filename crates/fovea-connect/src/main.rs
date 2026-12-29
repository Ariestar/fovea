#![forbid(unsafe_code)]

use std::env;
use std::io::{self, Write};
use std::process::ExitCode;

use fovea_connect::{SystemCommandRunner, Tools, run};

fn main() -> ExitCode {
    let args = match env::args_os()
        .skip(1)
        .map(|arg| arg.into_string())
        .collect::<Result<Vec<_>, _>>()
    {
        Ok(args) => args,
        Err(_) => {
            let _ = writeln!(io::stderr(), "error: arguments must be valid UTF-8");
            let _ = writeln!(io::stderr(), "Run 'fovea-connect --help' for usage.");
            return ExitCode::from(2);
        }
    };

    let tools = Tools::from_env();
    let runner = SystemCommandRunner;
    let mut stdout = io::stdout().lock();
    let mut stderr = io::stderr().lock();
    let code = run(&args, &tools, &runner, &mut stdout, &mut stderr);
    ExitCode::from(code)
}
