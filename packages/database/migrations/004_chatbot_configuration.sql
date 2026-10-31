ALTER TABLE chatbots ADD COLUMN welcome_message text NOT NULL DEFAULT 'How can I help you today?';
ALTER TABLE chatbots ADD COLUMN response_style text NOT NULL DEFAULT 'professional';
