use std::fmt;
use std::io::{self, Write};

/// User-facing failure. Usage errors exit with code 2; runtime errors with code 1.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CliError {
    Usage(String),
    Runtime(String),
}

impl CliError {
    pub fn usage(message: impl Into<String>) -> Self {
        Self::Usage(message.into())
    }

    pub fn runtime(message: impl Into<String>) -> Self {
        Self::Runtime(message.into())
    }

    pub fn message(&self) -> &str {
        match self {
            Self::Usage(message) | Self::Runtime(message) => message,
        }
    }

    pub fn exit_code(&self) -> u8 {
        match self {
            Self::Usage(_) => 2,
            Self::Runtime(_) => 1,
        }
    }
}

impl fmt::Display for CliError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.message())
    }
}

impl std::error::Error for CliError {}

pub(crate) fn output_error(err: io::Error) -> CliError {
    CliError::runtime(format!("failed to write output: {err}"))
}

pub(crate) fn write_line(out: &mut dyn Write, args: fmt::Arguments<'_>) -> Result<(), CliError> {
    out.write_fmt(args)
        .and_then(|()| out.write_all(b"\n"))
        .map_err(output_error)
}
